// 2268「惊喜好礼随心选」豪V当天卡领取编排
//
// 流程：
//   1. /task/info  查豪V卡状态；已领/达上限直接跳过
//   2. 进度不足则按 [浏览,浏览,下载] 补 /task/report_ad（裸发可累计）
//   3. /task/submit 选 1_3446 领奖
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
  GIFT2268_SVIP,
  AD_TYPE_VIEW,
  AD_TYPE_DOWNLOAD,
} from './kugou/gift2268.js';

const delay = (ms) => scheduler.wait(ms);
const sleep = (min, max) => delay(min + Math.random() * Math.max(0, max - min));

/** 广告上报序列：浏览 x2 + 下载 x1（对齐 ad_type_list=[2,2,3]） */
const AD_PLAN = [AD_TYPE_VIEW, AD_TYPE_VIEW, AD_TYPE_DOWNLOAD];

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
 * 单账号：领取豪V当天卡
 * @returns {Promise<{result: object, needRefresh: boolean}>}
 */
export async function runGiftChoice2268(user, log = () => {}, opts = {}) {
  const device = deriveDevice(user);
  const base = {
    status: '失败',
    done: 0,
    gift: GIFT2268_SVIP.name,
    awardKey: GIFT2268_SVIP.key,
    error: '',
    errcode: 0,
  };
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
          ...base,
          status: inactive ? '跳过' : '失败',
          error: info.error || `errcode ${info.errcode}`,
          errcode: info.errcode,
        },
        needRefresh,
      };
    }

    // 活动临时下线 / 未对本账号展示：奖励列表为空，安静跳过
    if (info.awards.length === 0) {
      return { result: { ...base, status: '跳过', error: '活动暂未开放或无奖励卡' }, needRefresh };
    }

    const svip = info.find(GIFT2268_SVIP.key);
    if (!svip) {
      return { result: { ...base, status: '跳过', error: '今日奖励列表无豪V当天卡' }, needRefresh };
    }
    if (svip.finish === 1 || svip.done >= 1 || svip.limitHit) {
      log(`[随心选] 豪V当天卡今日已领过，跳过`);
      return { result: { ...base, status: '已领取过', done: 1 }, needRefresh };
    }

    // 2) 补广告进度
    if (info.done < info.required) {
      log(`[随心选] 进度 ${info.done}/${info.required}，补广告上报`);
      for (const adType of AD_PLAN) {
        await sleep(...(opts.gap || [1500, 3000]));
        const r = await gift2268ReportAd(user, device, adType);
        const code = errcodeOf(r);
        if (code) {
          log(`[随心选] 上报 ad_type=${adType} 未成功：errcode ${code}${r?.error ? ` ${r.error}` : ''}`);
        }
      }
      info = parseGift2268Info(await gift2268Info(user, device));
    }

    // 3) 领奖
    await sleep(...(opts.gap || [1500, 3000]));
    const sub = parseGift2268Submit(await gift2268Submit(user, device, svip.type, svip.key, svip.giftId));

    if (sub.ok) {
      const giftDesc = sub.giftName || (sub.vipType === 'svip' ? `SVIP ${sub.vipDays} 天` : '');
      log(`[随心选] 豪V当天卡领取成功${giftDesc ? `（${giftDesc}）` : ''}${sub.coins ? `，+${sub.coins} 币` : ''}`);
      return {
        result: {
          ...base,
          status: '已领取',
          done: 1,
          coins: sub.coins,
          awardKey: sub.awardKey,
          giftId: sub.giftId,
          orderNo: sub.orderNo,
          giftName: sub.giftName,
          vipDays: sub.vipDays,
        },
        needRefresh,
      };
    }

    if (sub.errcode === 11002) needRefresh = true;
    const terminal = TERMINAL_CODES.has(sub.errcode);
    return {
      result: {
        ...base,
        status: terminal ? '跳过' : '失败',
        error: sub.error || `errcode ${sub.errcode}`,
        errcode: sub.errcode,
      },
      needRefresh,
    };
  } catch (e) {
    return { result: { ...base, error: e?.body?.msg || e?.message || String(e) }, needRefresh };
  }
}
