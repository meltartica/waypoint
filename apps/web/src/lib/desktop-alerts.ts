/**
 * Desktop notifications for answers that arrive while the tab is out of sight.
 *
 * Chrome and Firefox both implement the page-level `Notification` API, which is enough for
 * one case and honest about the other:
 *
 *  - **works:** the tab is open but hidden (another window, another tab, phone locked) and
 *    a run finishes. The page is alive, so it can raise a system notification.
 *  - **does not work:** the tab is CLOSED. That needs a service worker, Web Push and a
 *    VAPID key pair, plus a subscription table - a different feature with a server side,
 *    not a bigger version of this one.
 *
 * Permission is requested only when someone turns the feature ON, from a click. Asking on
 * load trains people to block the prompt, and a blocked prompt cannot be re-asked: the only
 * recovery is the browser's own site settings.
 */

const PREFERENCE_KEY = "waypoint.notify.desktop";

/** Whether this browser has the API at all (it is absent in some embedded webviews). */
export function alertsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

/** The stored preference. Off unless someone turned it on. */
export function alertsEnabled(): boolean {
  try {
    return localStorage.getItem(PREFERENCE_KEY) === "1";
  } catch {
    return false;
  }
}

/** What the browser currently says, without prompting. */
export function alertsPermission(): NotificationPermission | "unsupported" {
  if (!alertsSupported()) return "unsupported";
  return Notification.permission;
}

/**
 * Turn desktop alerts on or off.
 *
 * Turning ON asks for permission if it has not been decided, and reports what the browser
 * answered; a denial is not an error (the user said no), but it does mean the preference
 * stays off, because a stored "on" with no permission is a setting that silently does
 * nothing.
 */
export async function setAlertsEnabled(wanted: boolean): Promise<NotificationPermission | "unsupported"> {
  if (!wanted) {
    try {
      localStorage.setItem(PREFERENCE_KEY, "0");
    } catch {
      /* Private mode: the preference simply does not persist. */
    }
    return alertsPermission();
  }

  if (!alertsSupported()) return "unsupported";
  const permission =
    Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;

  try {
    localStorage.setItem(PREFERENCE_KEY, permission === "granted" ? "1" : "0");
  } catch {
    /* ignored as above */
  }
  return permission;
}

/**
 * Raise a notification, if the user asked for them and this browser can.
 *
 * Never throws: a notification is a courtesy, and a platform that refuses one (a permission
 * revoked between the check and the call, a focus policy) must not break the turn that has
 * already completed.
 */
export function notifyAnswerReady(opts: { title: string; body: string; onClick?: () => void }): void {
  if (!alertsEnabled() || alertPermissionGranted() === false) return;
  try {
    const notification = new Notification(opts.title, {
      body: opts.body.slice(0, 180),
      // One notification per conversation, so three quick turns do not stack three cards.
      tag: `waypoint-answer-${opts.title}`,
      silent: false,
    });
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        /* A background tab cannot always take focus; the click still navigates. */
      }
      opts.onClick?.();
      notification.close();
    };
    // Web notifications do not expire on their own; leaving one from yesterday on a phone
    // is worse than losing it.
    setTimeout(() => notification.close(), 15_000);
  } catch {
    /* Deliberately silent. */
  }
}

function alertPermissionGranted(): boolean {
  return alertsSupported() && Notification.permission === "granted";
}

/**
 * Should a finished answer interrupt the user?
 *
 * `document.hidden` covers a switched tab or a minimised window; `hasFocus()` covers the
 * case that window managers do not report, where the tab is visible but another window has
 * the keyboard. Either way: the user was not looking.
 */
export function userIsLookingElsewhere(): boolean {
  if (typeof document === "undefined") return false;
  return document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus());
}
