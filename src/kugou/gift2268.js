// 2268「惊喜好礼随心选」活动接口封装
//
// 与现有金币 / 豪华 VIP 同网关（/mstc/musicsymbol/v1），复用 svip.js 的
// request() 签名层、deriveDevice() 设备层与 USER_LABEL 指纹。
//
// 链路（抓包实测，2026-12-19）：
//   1. GET  /task/info?taskid=2268&source=70  详情：进度 progress + 四张奖励卡 award_list
//   2. POST /task/report_ad                    广告进度上报（ad_type 2=浏览 3=下载），裸发不校验 uni_verify_str
//   3. POST /task/submit                       领奖，extra={ad_award_type, ad_award_key, check:1} 选卡
//
// 与现有 coinSubmit 的口径差异：
//   query：source=70、vip_user_type=13、clientver=22009
//   body：is_vip=1、appver=1072、use_uni_award=1、extra 带选卡字段；ticket 算法不变
import { cryptoMd5 } from './crypto.js';
import { request, TICKET_SALT, USER_LABEL } from './svip.js';

export const GIFT2268_TASKID = 2268;

/** 目标奖励：豪V当天卡（svip 1 天） */
export const GIFT2268_SVIP = {
  type: 1,
  key: '1_3446',
  giftId: 3446,
  name: '豪V当天卡',
};

/** 广告类型：浏览 2 / 下载 3（顺序与次数以 info 的 ad_type_list 为准） */
export const AD_TYPE_VIEW = 2;
export const AD_TYPE_DOWNLOAD = 3;

/** 活动详情：GET /task/info?taskid=2268&source=70 */
export function gift2268Info(user, device) {
  return request(user, device, '/task/info', {
    params: { taskid: String(GIFT2268_TASKID), source: '70', clientver: '22009' },
  });
}

/**
 * 广告进度上报：POST /task/report_ad
 * 裸发（不带 uni_verify_str）服务端仍累计次数，errcode=0。
 */
export function gift2268ReportAd(user, device, adType) {
  const body = { taskid: GIFT2268_TASKID, ad_type: Number(adType) };
  return request(user, device, '/task/report_ad', {
    params: {
      source: '70',
      framework: 'hp',
      appver: '1072',
      target_ver: '2',
      srcappid: '2919',
      clientver: '22009',
    },
    body,
  });
}

/**
 * 领奖：POST /task/submit，按 award_type / award_key 选卡
 * @param {number} awardType 卡的 award_type（1=礼品/VIP，2=金币，4=红包）
 * @param {string} awardKey 卡的 award_key，如 1_3446
 * @param {number} [giftId] 礼品卡 gift_id（type=1 必带，对应 extra.ad_award_gift_id；
 *        12-20 实测：缺该字段礼品卡返 61027「商品有误」）
 */
export function gift2268Submit(user, device, awardType, awardKey, giftId = 0) {
  const ts = Math.floor(Date.now() / 1000);
  const extra = { ad_award_type: Number(awardType), ad_award_key: awardKey, check: 1 };
  if (Number(giftId) > 0) extra.ad_award_gift_id = Number(giftId);
  const body = {
    taskid: GIFT2268_TASKID,
    show_coins: 0,
    show_miles: 0,
    user_label: USER_LABEL,
    is_vip: 1,
    extra,
    framework: 'hp',
    appver: 1072,
    use_uni_award: 1,
    ticket: cryptoMd5(`${user.userid || ''}${GIFT2268_TASKID}${ts}${TICKET_SALT}`),
  };
  return request(user, device, '/task/submit', {
    ts,
    params: { source: '70', vip_user_type: '13', clientver: '22009', clienttime: String(ts) },
    body,
  });
}

/* ─────────────── 响应解析 ─────────────── */

function errcodeOf(body) {
  return Number(body?.errcode || body?.error_code || 0);
}

/** 解析 state 对象（/task/info 的 data.state，或 /task/submit 响应里的 data.state） */
export function parseGift2268State(state) {
  const st = state || {};
  const progress = st.progress || {};
  const list = Array.isArray(st.award_list) ? st.award_list : [];
  const adTypeList = Array.isArray(st.ad_type_list) && st.ad_type_list.length ? st.ad_type_list : [];
  const awards = list.map((a) => ({
    type: Number(a.award_type),
    key: String(a.award_key || ''),
    name: String(a.name || ''),
    giftId: Number(a.award_gift_id || 0),
    coins: Number(a.award_coins || 0),
    vipType: String(a.award_vip_type || ''),
    vipDays: Number(a.award_vip_days || 0),
    status: Number(a.award_status || 0),
    finish: Number(a.finish || 0),
    done: Number(a.done_award_count || 0),
    limitHit: Boolean(a.user_limit_hit),
  }));
  return {
    required: Number(progress.ad_required_count || 0),
    done: Number(progress.ad_done_count || 0),
    viewCount: Number(progress.view_day_ad_count || 0),
    downloadCount: Number(progress.download_day_ad_count || 0),
    adTypeList,
    awards,
    find: (key) => awards.find((a) => a.key === key),
  };
}

/** 解析 /task/info：进度 + 奖励卡列表 */
export function parseGift2268Info(body) {
  const d = body?.data || {};
  const base = parseGift2268State(d.state);
  if (!base.adTypeList.length && Array.isArray(d.profile?.ad_type_list)) {
    base.adTypeList = d.profile.ad_type_list;
  }
  return {
    ok: body?.status === 1 && !errcodeOf(body),
    errcode: errcodeOf(body),
    error: body?.error || '',
    ...base,
  };
}

/** 解析 /task/submit 领奖响应 */
export function parseGift2268Submit(body) {
  const code = errcodeOf(body);
  const awards = body?.data?.awards || {};
  const cur = awards.cur_award || {};
  // 礼品卡字段在 cur_award.award 嵌套层；红包/金币为平铺，这里两层都取
  const inner = cur.award && typeof cur.award === 'object' ? cur.award : cur;
  const order = cur.gift_order || awards.gift_order || {};
  const pick = (...ks) => ks.map((k) => cur[k] ?? inner[k]).find((v) => v != null && v !== '');
  return {
    ok: body?.status === 1 && !code,
    errcode: code,
    error: body?.error || '',
    coins: Math.floor(Number(awards.coins || 0)) || 0,
    awardKey: String(pick('award_key') || ''),
    finish: Number(pick('finish') || 0),
    done: Number(pick('done_award_count') || 0),
    vipType: String(pick('award_vip_type') || ''),
    vipDays: Number(pick('award_vip_days') || 0),
    giftId: Number(pick('award_gift_id') || order.gift_id || 0),
    orderNo: String(order.order_no || order.bz_order_no || ''),
    changeCoins: Math.floor(Number(order.change_coins || 0)) || 0,
    giftName: String(order.gift_name || ''),
    orderStatus: Number(order.status ?? 0),
    // 领奖后服务端会回带最新 state（进度重置 + 每张卡 finish 状态），供下一张卡直接续用
    state: body?.data?.state ? parseGift2268State(body.data.state) : null,
  };
}
