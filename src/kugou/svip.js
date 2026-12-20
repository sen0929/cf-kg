// 酷狗音乐「豪华 VIP / 超级 VIP」领取接口
//
// 提取自 EchoMusicNext 插件 std-vip-gift（MIT, Oneday5799）的 entry.mjs：
//   task/info  → 查今日进度（done_count / max_done_count / 礼品 id / 兑换状态）
//   gift/detail→ 查礼品需要的金币、周/日/账号上限、兑换间隔
//   task/submit→ 逐档完成进度，每档 +unitCoins（默认 1000）
//   gift/excharge → 用攒够的金币兑换 1 天豪华 VIP（taskid 2238 / gift 3518）
//
// 与概念版（/youth/*）完全独立：
//   - 网关 https://gateway.kugou.com/mstc/musicsymbol/v1
//   - appid 1005 / clientver 20909
//   - 业务响应为明文 JSON（无需 AES 解密），签名只有 md5
//
// 签名规则（与插件 Ae() 一致）：
//   web 路径（/task/info、/gift/excharge）：
//     web 盐 + 字典序 k=v 直连 + bodyJSON + web 盐，额外带
//     srcappid=2919 / framework=hp / appver=1069 / target_ver=2，clienttime 毫秒
//   其余路径（/gift/detail、/task/submit）：
//     android 盐 + 字典序 k=v 直连 + bodyJSON + android 盐，额外带 from=client，clienttime 秒
import { cryptoMd5 } from './crypto.js';
import { ANDROID_SIGN_SALT, WEB_SIGN_SALT } from './config.js';

const BASE = 'https://gateway.kugou.com';
const PREFIX = '/mstc/musicsymbol/v1';
const APPID = '1005';
const CLIENTVER = '20909';
const SRCAPPID = '2919';

export const SVIP_TASKID = 2238;
export const SVIP_GIFT_ID = 3518;

// task/submit 的 ticket 盐（插件里 $n）
export const TICKET_SALT = 't6us8yan^mEtWj7P';

const UA_WEB =
  'Android16-AndroidPhone-20909-130-0-HippyWebFragment#661004247/958959317/528178838/350369493/939954335-mobileCallProtocol-wifi';
const UA_POST =
  'Android16-AndroidPhone-20909-130-0-HippyWebFragment#661004247/958959317/528178838/350369493/939954335-MusicalNoteProtocol-wifi';

// 走 web 盐的路径（插件里的 Zn，另加实测可用的 /user/info、/lottery/info）
const WEB_PATHS = new Set([
  '/system/infos',
  '/task/sign_state',
  '/system/extra_tasks',
  '/task/info',
  '/task/report_ad',
  '/gift/excharge',
  '/user/info',
  '/lottery/info',
]);

// 使用 MusicalNoteProtocol UA 的路径（插件里的 er）
const POST_UA_PATHS = new Set([
  '/task/submit',
  '/task/signon',
  '/task/flip',
  '/lottery/exchange',
]);

// 任务上报需要的设备指纹（插件里的 tr，固定值照搬）
export const USER_LABEL = {
  val1: 0, val2: 1, val3: 0, val4: 0, val5: 0, val6: 131072, val7: 0, val8: 0,
  val9: 0, val10: 0, val11: 0, val12: 0, val13: 0, val14: 0, val15: 0, val16: 0,
  val17: 0, val18: 0, val19: 0, val20: 0, val21: 1795103972, val22: 0, val23: 1024,
  val24: 0, val25: 524482, val26: 1073741824, val27: 0, val28: 16, val29: 0,
  val30: 328, val31: 917504, val32: 128, val33: 44056576, val34: 19136524,
  val35: 8704, val36: 553648128, val37: 2232352, val38: 1024, val39: 196608,
  val40: 130, val41: 0, val42: 0, val43: 37748736, val44: 0, val45: 805441536,
  val46: 1024, val47: 0, val48: 536870912, val49: 393216,
};

/** hex 字符串转十进制（等价于插件里的 dt()） */
function hexToDec(hex) {
  try {
    return BigInt(`0x${hex}`).toString(10);
  } catch {
    return hex;
  }
}

/**
 * 设备标识，优先级：
 *   1. user.device（KV 账号记录自带的持久化设备）
 *   2. 现算：uuid=userid，mid=十进制(md5(userid))，dfid='-'
 */
export function deriveDevice(user) {
  const userid = String(user?.userid || '');
  const saved = user?.device;
  if (saved && saved.mid) {
    return {
      dfid: saved.dfid || '-',
      mid: saved.mid,
      uuid: saved.uuid || saved.guid || userid || '-',
    };
  }
  return {
    dfid: '-',
    mid: userid ? hexToDec(cryptoMd5(userid)) : hexToDec(cryptoMd5(String(user?.token || ''))),
    uuid: userid || '-',
  };
}

/** 秒级 clienttime（android 盐路径） */
function androidTime() {
  return Math.floor(Date.now() / 1000) + Math.floor(Math.random() * 7) - 3;
}

/** 毫秒级 clienttime（web 盐路径） */
function webTime() {
  return Date.now() + Math.floor(Math.random() * 5001) - 2500;
}

function signWeb(params, rawBody) {
  const joined = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('');
  return cryptoMd5(`${WEB_SIGN_SALT}${joined}${rawBody || ''}${WEB_SIGN_SALT}`);
}

function signAndroid(params, rawBody) {
  const joined = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('');
  return cryptoMd5(`${ANDROID_SIGN_SALT}${joined}${rawBody || ''}${ANDROID_SIGN_SALT}`);
}

/**
 * 统一请求：按路径决定盐 / 额外参数 / UA / clienttime 精度
 *
 * 金币任务模块（./coin.js）也复用这个函数，所以导出。
 */
export async function request(user, device, path, { params = {}, body, ts } = {}) {
  const web = WEB_PATHS.has(path);
  const clienttime = ts != null ? ts : web ? webTime() : androidTime();

  const p = {
    dfid: device.dfid,
    mid: device.mid,
    uuid: web ? device.uuid : '-',
    appid: APPID,
    clientver: CLIENTVER,
    clienttime: String(clienttime),
    userid: String(user.userid || ''),
    token: user.token || '',
  };
  if (!web) p.from = 'client';
  if (path === '/task/submit') {
    p.vip_user_type = '0';
    p.support_more_count = '1';
  }
  if (web) {
    p.srcappid = SRCAPPID;
    p.framework = 'hp';
    p.appver = '1069';
    p.target_ver = '2';
  }
  Object.assign(p, params);

  const rawBody = body === undefined || body === null ? '' : JSON.stringify(body);
  p.signature = web ? signWeb(p, rawBody) : signAndroid(p, rawBody);

  const qs = new URLSearchParams();
  for (const key of Object.keys(p)) qs.append(key, String(p[key]));

  const headers = {
    'User-Agent': POST_UA_PATHS.has(path) ? UA_POST : UA_WEB,
    'kg-rc': '1',
  };
  if (rawBody) headers['Content-Type'] = 'application/json; charset=utf-8';

  const res = await fetch(`${BASE}${PREFIX}${path}?${qs.toString()}`, {
    method: rawBody ? 'POST' : 'GET',
    headers,
    ...(rawBody ? { body: rawBody } : {}),
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { status: 0, error: `非 JSON 响应（HTTP ${res.status}）: ${text.slice(0, 120)}` };
  }
  return { httpStatus: res.status, ...data };
}

/** 今日进度：GET /task/info?taskid=2238&source=5 */
export function svipTaskInfo(user, device) {
  return request(user, device, '/task/info', {
    params: { taskid: String(SVIP_TASKID), source: '5' },
  });
}

/** 礼品详情：GET /gift/detail?gift_id=3518 */
export function svipGiftDetail(user, device, giftId = SVIP_GIFT_ID) {
  return request(user, device, '/gift/detail', {
    params: { gift_id: String(giftId) },
  });
}

/** 完成一档进度：POST /task/submit */
export function svipSubmit(user, device, unitCoins) {
  const ts = androidTime();
  return request(user, device, '/task/submit', {
    ts,
    params: { source: '5', clienttime: String(ts) },
    body: {
      taskid: SVIP_TASKID,
      show_coins: Math.floor(unitCoins) || 0,
      show_miles: 0,
      user_label: USER_LABEL,
      is_vip: 0,
      extra: {},
      framework: 'hp',
      appver: 1069,
      ticket: cryptoMd5(
        `${user.userid || ''}${SVIP_TASKID}${ts}${TICKET_SALT}`
      ),
    },
  });
}

/** 兑换礼品：POST /gift/excharge */
export function svipExchange(user, device, coins, giftId = SVIP_GIFT_ID) {
  return request(user, device, '/gift/excharge', {
    params: { source: '71', appver: '1070' },
    body: {
      gift_id: giftId,
      coins: Math.floor(coins) || 0,
      ad_claim: 1,
      taskid: SVIP_TASKID,
    },
  });
}

/* ─────────────── 响应解析 ─────────────── */

/** 解析 /task/info 响应 */
export function parseTaskInfo(body) {
  const d = body?.data || {};
  const state = d.state || {};
  const profile = d.profile || {};
  const awards = Array.isArray(state.awards) ? state.awards : [];

  const errcode = Number(body?.errcode || body?.error_code || 0);
  const done = Number(state.done_count ?? 0);
  const max = Number(state.max_done_count ?? profile.max_done_count ?? 5) || 5;
  const unitCoins = Number(awards[0]?.coins ?? 1000) || 1000;
  const lastAward = awards[max - 1] || {};
  const gift = lastAward.extra_gift || {};

  const empty = done === 0 && awards.length === 0 && Object.keys(state).length === 0;

  return {
    ok: body?.status === 1 && !errcode,
    errcode,
    error: body?.error || '',
    eligible: !empty && errcode !== 11005,
    done,
    max,
    unitCoins,
    giftId: Number(gift.gift_id || SVIP_GIFT_ID),
    exchangeStatus: Number(gift.exchange_status || 0),
    orderNo: String(gift.exchange_order_no || ''),
    todayExchangeCount: Number(gift.today_exchange_count || 0),
  };
}

/** 解析 /gift/detail 响应 */
export function parseGiftDetail(body) {
  const d = body?.data || {};
  const errcode = Number(body?.errcode || body?.error_code || 0);
  return {
    ok: body?.status === 1 && !errcode,
    errcode,
    error: body?.error || '',
    coins: Math.floor(Number(d.coins || 0)),
    name: String(d.name || ''),
    canExchange: d.can_excharge !== false,
    weekExceeded: d.week_limit_exceeded === true,
    dayLimitHit: d.day_user_limit_hit === true,
    userLimitHit: d.user_limit_hit === true,
    intervalExceeded: d.exchange_interval_exceeded === true,
  };
}

/** 解析 /task/submit 响应里本次获得的币 */
export function parseSubmit(body) {
  const errcode = Number(body?.errcode || body?.error_code || 0);
  const awards = body?.data?.awards || {};
  return {
    ok: body?.status === 1 && !errcode,
    errcode,
    error: body?.error || '',
    coins: Math.floor(Number(awards.coins || 0)) || 0,
  };
}

/** 解析 /gift/excharge 响应（61016 = 今日已领） */
export function parseExchange(body) {
  const errcode = Number(body?.errcode || body?.error_code || 0);
  if (body?.status === 1 && !errcode) {
    return { ok: true, alreadyClaimed: false, orderNo: String(body?.data?.order_no || ''), message: '' };
  }
  if (errcode === 61016) {
    return { ok: false, alreadyClaimed: true, orderNo: '', message: '今天的豪华 VIP 已经领取过了' };
  }
  return {
    ok: false,
    alreadyClaimed: false,
    orderNo: '',
    message: `兑换失败${errcode ? `（${errcode}）` : ''}${body?.error ? `：${body.error}` : ''}`,
  };
}

/** 限制原因文案 */
export function limitText(g) {
  if (g.dayLimitHit) return '今日已达兑换上限';
  if (g.weekExceeded) return '本周已兑换过（每周一刷新）';
  if (g.userLimitHit) return '已达账号兑换上限';
  if (g.intervalExceeded) return '未到兑换间隔';
  return '不满足兑换条件';
}
