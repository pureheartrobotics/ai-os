/**
 * 看守看守者。
 *
 * watchdog 靠 cron 每 5 分钟启动一次。它最大的弱点就是它自己：cron 停了、条目被
 * 改坏、脚本崩了，它就不再检查任何东西——而这段时间里一切看起来都正常。一个从不
 * 运行的守护检查比没有更糟，因为它会让人以为有人在看。
 *
 * 所以反过来：服务每个调度 tick 都读一次 watchdog 的状态文件，发现它太久没跑就
 * 自己发一封信。两者互相看着，任一方失效都能被另一方说清楚，而不会互等死锁——
 * watchdog 读服务，服务只读一个 JSON 文件。
 *
 * 去重状态放在内存里：服务重启会重置，最坏情况是重启后多发一封，而重启本来也值得
 * 让人知道。写文件不行——服务的文件系统是只读的（ProtectSystem=strict），这是刻意
 * 的设计，不该为了一封告警把它打开。
 */
import { sendConfig, sendMail } from "./mail-send.mjs";
import { ownerWorkspaceKey } from "./owner.mjs";
import { runAs } from "./tenant-context.mjs";
import { watchdogHealth } from "./watchdog-health.mjs";

/** 持续停摆时的重复提醒间隔。和 watchdog 自己用的一致。 */
const REALERT_MS = 6 * 60 * 60 * 1000;

const seen = {
  /** 上一轮是否处于「watchdog 停摆」状态。 */
  alerting: false,
  /** 上一次发信时间，用来限流。 */
  lastNotifiedAt: 0,
};

/** 测试用：清空去重状态。 */
export function resetSelfWatch() {
  seen.alerting = false;
  seen.lastNotifiedAt = 0;
}

/**
 * 检查一次并（按需）发信。返回本次是否发了一封，方便测试与日志。
 *
 * 不抛错：它挂在调度 tick 里，任何异常都不该让提醒扫描失败。
 */
export async function checkSelfWatch({ now = Date.now(), file, notify = sendAlert } = {}) {
  const health = watchdogHealth({ now, file });

  // 没有状态文件 = 这台机器根本没装 watchdog（托管形态）。不是故障。
  if (!health.present) {
    seen.alerting = false;
    return { alerted: false, reason: "not-installed" };
  }

  if (health.ok) {
    if (seen.alerting) {
      seen.alerting = false;
      seen.lastNotifiedAt = 0;
      await notify(
        "Charm 自检恢复运行",
        "守护检查已经重新在跑。\n\n之前它停了一段时间，期间的故障没有人被告知。"
      ).catch(() => {});
      return { alerted: true, reason: "recovered" };
    }
    return { alerted: false, reason: "healthy" };
  }

  const alreadyNotifiedRecently =
    seen.alerting && now - seen.lastNotifiedAt < REALERT_MS;
  if (alreadyNotifiedRecently) {
    return { alerted: false, reason: "still-broken" };
  }

  const ok = await notify(
    "Charm 自检已停止",
    [
      "守护检查本身没有在运行，所以现在没有任何故障会被自动报告。",
      "",
      `原因：${health.detail || "未知"}`,
      "",
      "排查：",
      "- 看 cron 服务：systemctl status crond",
      "- 看条目：crontab -u charm -l",
      "- 看日志：tail -20 /var/backups/charm/watchdog.log",
      "",
      "这封信由 charm-server 自己发出，因为 watchdog 已经无法告诉你这件事了。",
    ].join("\n")
  ).catch(() => false);

  // 发不出去也要记状态，否则每 30 秒重试一次发送（邮件未配置时会变成死循环）。
  seen.alerting = true;
  seen.lastNotifiedAt = now;
  return { alerted: ok, reason: ok ? "stale" : "send-failed" };
}

async function sendAlert(subject, body) {
  const config = sendConfig();
  if (!config.configured) return false;
  const ownerKey = ownerWorkspaceKey();
  const result = await runAs(ownerKey, () =>
    sendMail(ownerKey, {
      to: config.user,
      subject,
      body,
    })
  );
  return Boolean(result && result.ok);
}
