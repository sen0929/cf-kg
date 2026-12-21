// 2268「惊喜好礼随心选」顺序领取编排
//
// 流程：按奖励列表顺序逐张领取，领到「1天蝰蛇音质(1_3796)」即停（其后的 1天装扮卡 1_3812 不领）
//   1. /task/info  查进度与奖励卡状态；已领/达上限的卡跳过
//   2. 每张卡：进度不足则按 info 返回的 ad_type_list 续补 /task/report_ad（裸发可累计）
//   3. /task/submit 选卡领奖；用响应里的 state 刷新下一步状态（进度重置、各卡 finish）
//
// 说明：本模块为纯新增，未改动现有金币 / 豪华 VIP 流程；
//       cron 由 index.js 的 06:05 班次（CRON_GIFT2268）调用。
import { deriveDevice } from './kugou/svip.js';
import {
  gift2268Info,
  gift2268ReportAd,
  gift2268Submit,
  parseGift2268Info,
  parseGift2268Submit,
  AD_TYPE_VIEW,
} from './kugou/gift2268.js';

const delay = (ms) => scheduler.wait(ms);
const sleep = (min, max) => delay(min + Math.random() * Math.max(0, max - min));

/** 领到这张卡就停（含）：1天蝰蛇音质 1_3796 */
export const GIFT2268_STOP_KEY = '1_3796';
/** 明确不领的卡：1天装扮卡 1_3812 */
const EXCLUDE_KEYS = new Set(['1_3812']);
/** 单次 cron 最多领几张：免费版每次 50 个子请求，每张卡约 5 次 fetch，留足余量 */
const MAX_TARGETS = 6;

/** 终态错误码：活动/资格层面今天到此为止，不再重试（不算失败） */
const TERMINAL_CODES = new Set([50003, 11005, 11006, 61016, 130012]);

/** 错误码是否属于「活动未开放/无资格」这类安静跳过 */
function isInactive(code) {
  return TERMINAL_CODES.has(code);
}

function errcodeOf(body) {
  return Number(body?.errcode || body?.error_code || 0);
}

/**
 * 单账号：按奖励列表顺序领到 1_3796 为止
 * @returns {Promise<{result: object, needRefresh: boolean}>}
 */
export async function runGiftChoice2268(user, log = () => {}, opts = {}) {
  const device = deriveDevice(user);
  const cards = [];
  let needRefresh = false;

  try {
    await sleep(opts.warmupMinMs ?? 800, opts.warmupMaxMs ?? 2000);

    // 1) 详情
    let info = parseGift2268Info(await gift2268Info(user, device));
    if (!info.ok) {
      if (info.errcode === 11002) needRefresh = true;
      const inactive = isInactive(info.errcode);
      return {
        result: {
          status: inactive ? '跳过' : '失败',
          done: 0,
          cards,
          error: info.error || `errcode ${info.errcode}`,
          errcode: info.errcode,
        },
        needRefresh,
      };
    }

    // 活动临时下线 / 未对本账号展示：奖励列表为空，安静跳过
    if (info.awards.length === 0) {
      return {
        result: { status: '跳过', done: 0, cards, error: '活动暂未开放或无奖励卡', errcode: 0 },
        needRefresh,
      };
    }

    // 目标卡：奖励列表顺序，到 STOP_KEY 为止；编号黑名单 + 名称含「装扮」的卡一律不领
    //（列表里没有 STOP_KEY 时领全部，仍排除装扮类卡）
    const stopIdx = info.awards.findIndex((a) => a.key === GIFT2268_STOP_KEY);
    let targets = (stopIdx >= 0 ? info.awards.slice(0, stopIdx + 1) : info.awards.slice()).filter(
      (a) => !EXCLUDE_KEYS.has(a.key) && !/装扮/.test(a.name)
    );
    // 按当天广告次数动态算单次上限：每张卡约 (required + 1) 次 fetch，44 次预算留给各张卡
    const cap = Math.max(1, Math.min(MAX_TARGETS, Math.floor(44 / (Math.max(1, info.required) + 1))));
    if (targets.length > cap) {
      log(`[随心选] 目标卡 ${targets.length} 张，超过本次预算 ${cap} 张（每张需 ${info.required} 次广告），只领前 ${cap} 张`);
      targets = targets.slice(0, cap);
    }

    for (const t of targets) {
      const cur = info.find(t.key) || t;
      if (cur.finish === 1 || cur.done >= 1 || cur.limitHit) {
        log(`[随心选] ${cur.name} 今日已领过，跳过`);
        cards.push({ key: cur.key, name: cur.name, status: '已领取过' });
        continue;
      }

      // 2) 补广告进度：按 ad_type_list 从已完成位置续补（领完一张进度会重置，下一张要重新补满）
      if (info.done < info.required) {
        log(`[随心选] ${cur.name}：进度 ${info.done}/${info.required}，补广告上报`);
        const rawPlan = info.adTypeList.length
          ? info.adTypeList
          : Array.from({ length: info.required }, () => AD_TYPE_VIEW);
        // 只报到 required 为止：列表比 required 长就截断，比 required 短下面用浏览补齐
        const plan = rawPlan.slice(0, info.required);
        for (let i = info.done; i < plan.length; i++) {
          await sleep(...(opts.gap || [1500, 3000]));
          const r = await gift2268ReportAd(user, device, plan[i]);
          const code = errcodeOf(r);
          if (code) {
            log(`[随心选] 上报 ad_type=${plan[i]} 未成功：errcode ${code}${r?.error ? ` ${r.error}` : ''}`);
          }
        }
        // 列表长度不足要求次数时，剩余按浏览补齐
        for (let i = plan.length; i < info.required; i++) {
          await sleep(...(opts.gap || [1500, 3000]));
          const r = await gift2268ReportAd(user, device, AD_TYPE_VIEW);
          const code = errcodeOf(r);
          if (code) log(`[随心选] 上报补浏览 ad_type=${AD_TYPE_VIEW} 未成功：errcode ${code}`);
        }
      }

      // 3) 领奖
      await sleep(...(opts.gap || [1500, 3000]));
      const sub = parseGift2268Submit(await gift2268Submit(user, device, cur.type, cur.key, cur.giftId));

      if (sub.ok) {
        const desc = sub.giftName && sub.giftName !== cur.name ? `（${sub.giftName}）` : '';
        log(`[随心选] ${cur.name} 领取成功${desc}${sub.coins ? `，+${sub.coins} 币` : ''}`);
        cards.push({
          key: cur.key,
          name: cur.name,
          status: '已领取',
          coins: sub.coins,
          orderNo: sub.orderNo,
          giftName: sub.giftName,
        });
        // 用提交响应里的 state 刷新（进度重置 + 新 finish），拿不到再补查一次
        if (sub.state) {
          info = sub.state;
        } else {
          info = parseGift2268Info(await gift2268Info(user, device));
          if (!info.ok) break;
        }
        continue;
      }

      if (sub.errcode === 11002) needRefresh = true;
      const terminal = TERMINAL_CODES.has(sub.errcode);
      log(`[随心选] ${cur.name} 领取未成功：errcode ${sub.errcode}${sub.error ? ` ${sub.error}` : ''}`);
      cards.push({
        key: cur.key,
        name: cur.name,
        status: terminal ? '跳过' : '失败',
        errcode: sub.errcode,
        error: sub.error || `errcode ${sub.errcode}`,
      });
      // 终态（已领/无资格/上限）跳到下一张；其它错误（登录态/系统繁忙）不再往下试
      if (!terminal) break;
    }

    const claimed = cards.filter((c) => c.status === '已领取');
    const failed = cards.filter((c) => c.status === '失败');
    const status = claimed.length > 0 ? '已领取' : failed.length > 0 ? '失败' : cards.length > 0 ? '已领取过' : '跳过';
    return {
      result: {
        status,
        done: claimed.length,
        total: targets.length,
        coins: claimed.reduce((s, c) => s + (c.coins || 0), 0),
        cards,
        error: failed[0]?.error || '',
        errcode: failed[0]?.errcode || 0,
      },
      needRefresh,
    };
  } catch (e) {
    return {
      result: {
        status: '失败',
        done: 0,
        cards,
        error: e?.body?.msg || e?.message || String(e),
        errcode: 0,
      },
      needRefresh,
    };
  }
}