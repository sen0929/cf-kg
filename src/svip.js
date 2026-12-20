// 豪华 VIP（酷狗音乐超级 VIP）领取编排
//
// 每天流程（对应插件 W()）：
//   1. /task/info       查今日进度（done/max、礼品 id、兑换状态）
//   2. /gift/detail     查礼品需要的金币 + 周/日/账号上限 + 兑换间隔
//   3. /task/submit ×N  逐档做进度，每档 +unitCoins（默认 1000）
//   4. /gift/detail     复查是否满足兑换条件
//   5. /gift/excharge   兑换 1 天豪华 VIP（errcode 61016 = 今日已领）
//   6. /task/info       复查拿订单号
import { beijingDate } from './checkin.js';
import { loginByToken } from './kugou/endpoints.js';
import {
  deriveDevice,
  svipTaskInfo,
  svipGiftDetail,
  svipSubmit,
  svipExchange,
  parseTaskInfo,
  parseGiftDetail,
  parseSubmit,
  parseExchange,
  limitText,
} from './kugou/svip.js';

const delay = (ms) => scheduler.wait(ms);
const sleep = (min, max) => delay(min + Math.random() * Math.max(0, max - min));

function maskIdentifier(value) {
  const s = String(value ?? '');
  if (s.length === 0) return '';
  if (s.length <= 2) return '*'.repeat(s.length);
  if (s.length <= 6) return `${s[0]}***${s[s.length - 1]}`;
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}

function maskDisplayName(name) {
  const s = String(name ?? '');
  if (s.length === 0) return '';
  if (s.length === 1) return `${s[0]}********`;
  if (s.length === 2) return `${s[0]}********${s[1]}`;
  return `${s.slice(0, 3)}***${s.slice(-2)}`;
}

function errcodeOf(body) {
  return Number(body?.errcode || body?.error_code || 0);
}

function describeError(body) {
  const code = errcodeOf(body);
  if (code === 11005) return '该账号暂无豪华 VIP 领取资格';
  if (code === 11002) return '登录态已失效，请重新扫码';
  const msg = body?.error || '';
  return msg || `请求失败${code ? `（${code}）` : ''}`;
}

/**
 * 单账号：只读查询（给 /api/svip/status 用，不产生任何领取动作）
 */
export async function svipQuery(user) {
  const device = deriveDevice(user);
  const infoBody = await svipTaskInfo(user, device);
  const info = parseTaskInfo(infoBody);
  let detail = null;
  if (info.ok && info.eligible) {
    detail = parseGiftDetail(await svipGiftDetail(user, device, info.giftId));
  }
  return { info, detail, errcode: errcodeOf(infoBody), raw: infoBody };
}

/**
 * 单账号：完整领取
 * @returns {Promise<{result: object, user: object, needRefresh: boolean}>}
 */
async function svipOne(user, log, opts = {}) {
  const logs = [];
  const nickname = user.nickname ? maskDisplayName(user.nickname) : maskIdentifier(user.userid);
  const put = (level, msg) => {
    logs.push({ level, msg, t: Date.now() });
    log(`[豪华VIP] ${nickname} ${msg}`);
  };
  const base = {
    nickname,
    status: '失败',
    done: 0,
    max: 5,
    coins: 0,
    gift: '1天豪华VIP',
    orderNo: '',
    error: '',
    logs,
  };

  let needRefresh = false;
  let cur = user;
  let device = deriveDevice(cur);

  put('info', '开始检查今日豪华 VIP 状态');

  try {
    // 预热（与插件的 warmupMinMs/MaxMs 对齐，降低风控概率）
    await sleep(opts.warmupMinMs ?? 1200, opts.warmupMaxMs ?? 3000);

    let infoBody = await svipTaskInfo(cur, device);
    let code = errcodeOf(infoBody);

    // token 失效 → 走 /v5/login_by_token 刷新一次后重试
    if (code === 11002) {
      put('warn', '登录态失效，尝试刷新 token');
      try {
        const r = await loginByToken(cur);
        const fresh = r?.body?.data?.token;
        if (r?.body?.status === 1 && fresh && fresh !== cur.token) {
          cur = { ...cur, token: fresh };
          device = deriveDevice(cur);
          needRefresh = true;
          put('info', 'token 已刷新');
          infoBody = await svipTaskInfo(cur, device);
          code = errcodeOf(infoBody);
        }
      } catch (e) {
        put('warn', `token 刷新失败: ${e?.body?.msg || e?.message || e}`);
      }
    }

    const info = parseTaskInfo(infoBody);
    if (!info.ok) {
      const msg = describeError(infoBody) || info.error;
      put('error', msg);
      return {
        result: { ...base, status: code === 11005 ? '无资格' : '失败', error: msg },
        user: cur,
        needRefresh,
      };
    }

    put('info', `今日进度 ${info.done}/${info.max}，单档 ${info.unitCoins} 币，礼品 ${info.giftId}`);

    if (!info.eligible) {
      put('warn', '该账号暂无领取资格');
      return {
        result: { ...base, status: '无资格', done: info.done, max: info.max, error: '暂无领取资格' },
        user: cur,
        needRefresh,
      };
    }

    if (info.exchangeStatus === 2) {
      put('info', '今天已经领取过豪华 VIP，无需重复领取');
      return {
        result: {
          ...base,
          status: '已领取过',
          done: info.done,
          max: info.max,
          orderNo: info.orderNo,
          gift: '1天豪华VIP',
        },
        user: cur,
        needRefresh,
      };
    }

    // 先看礼品是否还能兑换（周上限 / 账号上限 / 间隔）
    let detail = parseGiftDetail(await svipGiftDetail(cur, device, info.giftId));
    if (!detail.ok) {
      const msg = describeError({ errcode: detail.errcode, error: detail.error });
      put('error', `礼品详情查询失败：${msg}`);
      return {
        result: { ...base, status: '失败', done: info.done, max: info.max, error: msg },
        user: cur,
        needRefresh,
      };
    }
    if (detail.weekExceeded || detail.dayLimitHit || detail.userLimitHit || detail.intervalExceeded) {
      const msg = `当前不可领取（${limitText(detail)}）`;
      put('warn', msg);
      return {
        result: { ...base, status: '跳过', done: info.done, max: info.max, error: msg },
        user: cur,
        needRefresh,
      };
    }

    let done = info.done;
    let coins = 0;

    // 逐档完成进度
    for (let i = done; i < info.max; i += 1) {
      await sleep(opts.stepMinMs ?? 4000, opts.stepMaxMs ?? 8000);
      const body = await svipSubmit(cur, device, info.unitCoins);
      const got = parseSubmit(body);
      if (!got.ok || got.coins <= 0) {
        const msg = `第 ${i + 1} 档执行失败: ${describeError({ errcode: got.errcode, error: got.error })}`;
        put('error', msg);
        return {
          result: { ...base, status: '失败', done: i, max: info.max, coins, error: msg },
          user: cur,
          needRefresh,
        };
      }
      coins += got.coins;
      done += 1;
      put('info', `第 ${done}/${info.max} 档完成，+${got.coins} 币（本轮累计 ${coins}）`);
    }

    // 复查礼品状态与所需金币
    await sleep(opts.exchangeMinMs ?? 2500, opts.exchangeMaxMs ?? 7000);
    detail = parseGiftDetail(await svipGiftDetail(cur, device, info.giftId));
    if (!detail.ok) {
      const msg = describeError({ errcode: detail.errcode, error: detail.error });
      put('error', `兑换前复查失败：${msg}`);
      return {
        result: { ...base, status: '失败', done, max: info.max, coins, error: msg },
        user: cur,
        needRefresh,
      };
    }
    if (!detail.canExchange) {
      const msg = `当前不可领取（${limitText(detail)}）`;
      put('warn', msg);
      return {
        result: { ...base, status: '未达标', done, max: info.max, coins, error: msg },
        user: cur,
        needRefresh,
      };
    }

    put('info', `正在兑换（需要 ${detail.coins} 币）`);
    const exchange = parseExchange(await svipExchange(cur, device, detail.coins, info.giftId));
    if (!exchange.ok) {
      if (exchange.alreadyClaimed) {
        put('info', exchange.message);
        return {
          result: { ...base, status: '已领取过', done, max: info.max, coins, error: '' },
          user: cur,
          needRefresh,
        };
      }
      put('error', exchange.message);
      return {
        result: { ...base, status: '失败', done, max: info.max, coins, error: exchange.message },
        user: cur,
        needRefresh,
      };
    }

    // 复查拿最终订单号（失败不影响结果）
    let orderNo = exchange.orderNo;
    try {
      const after = parseTaskInfo(await svipTaskInfo(cur, device));
      if (after.ok && after.orderNo) orderNo = after.orderNo;
      if (after.ok) done = Math.max(done, after.done);
    } catch {
      /* 忽略 */
    }

    put('info', `已领取 1 天豪华 VIP${orderNo ? `，订单号 ${orderNo}` : ''}`);
    return {
      result: { ...base, status: '已领取', done, max: info.max, coins, orderNo },
      user: cur,
      needRefresh,
    };
  } catch (e) {
    const msg = e?.body?.msg || e?.message || String(e);
    put('error', `流程异常: ${msg}`);
    return { result: { ...base, status: '失败', error: msg }, user: cur, needRefresh };
  }
}

/**
 * 多账号领取
 * @param {Array<{userid: string, token: string, nickname?: string}>} users
 * @param {(msg: string) => void} log
 */
export async function runSvip(users, log = () => {}, opts = {}) {
  const results = [];
  const refreshed = [];
  let needRefresh = false;

  for (const user of users) {
    const { result, user: after, needRefresh: nr } = await svipOne(user, log, opts);
    results.push(result);
    if (nr) {
      needRefresh = true;
      refreshed.push(after);
    } else {
      refreshed.push(user);
    }
  }

  const success = results.filter((r) => r.status === '已领取' || r.status === '已领取过').length;
  const fail = results.filter((r) => r.status === '失败').length;

  return {
    date: beijingDate(),
    results,
    summary: {
      total: results.length,
      success,
      fail,
      claimed: results.filter((r) => r.status === '已领取').length,
    },
    needRefresh,
    refreshedUsers: refreshed,
  };
}
