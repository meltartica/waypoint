/**
 * How a refused human check is described to the user.
 *
 * The wording is load-bearing, so it lives here rather than as string literals at each call
 * site - three of them exist (the form's submit, the SSO button, and Cap's own widget
 * errors) and they must not describe the same gate three different ways.
 *
 * ## Why the message names the widget's own words
 *
 * The widget's label is "Verify you are human", so the copy repeats those words. "Complete
 * the captcha" would be the term the CODE uses; a user who does not know that word has
 * nothing on screen to match it to, and the message stops being an instruction.
 *
 * ## Why it ends in the action
 *
 * "then sign in" / "then continue with SSO" makes the refusal read as a detour rather than
 * a dead end. The thing a user is actually unsure about after a refusal is whether the
 * button still works, and that clause answers it.
 *
 * ## Why it does not say "above"
 *
 * An earlier draft did, which was true of the button pressed but became false the moment
 * the page scrolled the widget into view. The scroll solves "where is it"; a direction in
 * the copy can only contradict it. "first" stays true wherever the sentence is read.
 *
 * ## Why the title is not one fixed string
 *
 * "Human check required" is right when the check was skipped and wrong when Cap is down -
 * nothing is required of the user there, the instance is broken. A single title would make
 * one of the two cases lie about whose problem it is.
 */
export interface CaptchaNotice {
  title: string
  message: string
}

/** The check has not been solved, and the action needs it. */
export function captchaFirstNotice(action: string): CaptchaNotice {
  return {
    title: "Human check required",
    message: `Verify you are human first, then ${action}.`,
  }
}

/**
 * A refusal that came back from the server, keyed by its error code.
 *
 * The messages are the server's, because they were written for this exact widget and the
 * two must not drift. Only the title is chosen here, from the code - which is the one piece
 * of information the message text does not carry.
 */
export function captchaNoticeFromServer(code: string | undefined, message: string): CaptchaNotice {
  if (code === "CAPTCHA_UNAVAILABLE") {
    return { title: "Verification unavailable", message }
  }
  return { title: "Human check required", message }
}

/**
 * Cap's own failure, reported by the widget itself.
 *
 * "Verification failed" rather than "required": the widget tried and could not finish, so
 * telling the user it is required would describe a step they already took.
 */
export function captchaWidgetNotice(message: string): CaptchaNotice {
  return { title: "Verification failed", message }
}
