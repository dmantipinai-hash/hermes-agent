/**
 * PREVIEW ACT — performs the agent's interactions inside the preview pane's
 * guest page, so the pane bridge (browser_* verbs) drives whatever web app is open in the in-app
 * browser.
 *
 * The guest page is out-of-process; nothing here can touch its DOM directly.
 * Two separate channels reach it, and the split matters:
 *
 *   - `executeJavaScript` injects the engine SOURCE (see
 *     lib/preview-act/act-in-page.ts's self-containment contract) to RESOLVE
 *     and READ — turn '@e5' into a node, measure it, inventory the page. It is
 *     parked on a window global alongside the ref holder so refs survive
 *     between calls, and it vanishes with the page, so a navigation drops the
 *     refs and the engine reports that instead of clicking the wrong node.
 *   - `sendInputEvent` (preview-drive.ts) does the ACTING, as real Chromium
 *     input. Script can only dispatch synthetic events, which the page can tell
 *     apart and which never move the browser's own hover or focus target.
 *
 * Panes with no input channel — a remote HTML preview — fall back to the
 * engine's synthetic events, which is worse but still works.
 *
 * A mutating action settles briefly and returns a fresh inventory, so the
 * click → re-read → click loop costs one round trip instead of two.
 *
 * Dynamic-imported by the gateway event handler so the engine payload stays
 * out of the boot path.
 */

import { actInPage, type PreviewActAction, type PreviewActResult } from '@/lib/preview-act/act-in-page'
import { watchInPage } from '@/lib/preview-act/watch-in-page'

import {
  clickAt,
  wait,
  glideTo,
  pointerPlaced,
  pressKey,
  selectAll,
  typeText,
  wheelBy
} from './preview-drive'
import { activePreviewInput, previewInputFor, type PreviewInputHandle } from './preview-input'
import { activePreviewNav, previewNavFor, type PreviewNavHandle } from './preview-nav'
import {
  activePreviewScriptRunner,
  previewScriptRunnerFor,
  type PreviewScriptRunner
} from './preview-script-runner'

/** Verbs the pane owns; a guest page cannot drive its own history. */
const NAV_ACTIONS: readonly (keyof PreviewNavHandle)[] = ['back', 'forward', 'reload']

/** How long a click/type is given to land before the page is re-inventoried.
 *  Long enough for a framework re-render, short enough not to stall the turn.
 *  A render that misses this window is not lost — the NEXT action re-reads the
 *  page anyway, so the cost of being early is a slightly stale inventory, not a
 *  wrong one. That trade is worth several hundred ms on every single step. */
const SETTLE_MS = 220

/** Hover-удержание до переинвентаря: CSS-меню с переходом (Vector «Инструменты»)
 *  раскрываются не мгновенно, и инвентарь, пришедший раньше меню, выглядел как
 *  «hover не работает» (#live round 9). */
const HOVER_DWELL_MS = 350

/** Cap on one round trip into the guest page. A click that starts a navigation
 *  tears the document down mid-settle, so the injected promise dies with it and
 *  `executeJavaScript` never settles — without this the tool eats its whole
 *  45s bridge deadline for what was actually a successful click. */
const ACT_TIMEOUT_MS = 8_000

/** Verbs that get the look-then-act treatment: locate the target, walk the
 *  pointer there, then send real input. Actions with no single target (scroll,
 *  elements) are absent and skip it. */
const DRIVEN: readonly string[] = ['click', 'hover', 'press', 'type']

/** Verbs that put the mouse button down, and so are the only ones the pointerdown
 *  witness can speak to. `press` and `hover` never click, so demanding a witness
 *  from them would report every one of them as a failure. */
const CLICKS: readonly string[] = ['click', 'type']

const NOTHING_OPEN = 'No live page is open in the in-app browser — open one with open_preview first.'

const NAVIGATED = 'The page stopped answering right after — it is probably navigating. Call elements to see where you landed.'

/** Locate never returned, so the pointer was not sent. That is not a
 *  navigation: nothing this action did could have moved the page. */
const UNANSWERED =
  'The page did not answer in time, so no input was sent. Call elements to see whether it is still the same page.'

/** A fingerprint of the overlay's source, so the guest page can tell that the
 *  code it is running has changed underneath it.
 *
 *  It needs one because the overlay memoizes its own chrome: the cursor, the
 *  lock frame and the scan line are built ONCE per page and then reused, so an
 *  edit to any of their styles lands in the injected source, gets injected, and
 *  changes nothing — the layers it would have styled were built by the previous
 *  version and are still on the page. In dev that reads as "HMR didn't pick up
 *  my CSS"; in production it is a long-lived tab pinned to whichever build first
 *  touched it, across an app upgrade.
 *
 *  Content-addressed rather than a length or a version literal: the change that
 *  exposed this was one hex colour for another, which is byte-for-byte the same
 *  length, and a hand-maintained version is a step someone forgets. */
const WATCH_TAG = (() => {
  const source = watchInPage.toString()
  let hash = 5381

  for (let i = 0; i < source.length; i++) {
    hash = ((hash << 5) + hash + source.charCodeAt(i)) | 0
  }

  return hash
})()

/** Injected once per page: the engine, the overlay, and the two helpers every
 *  script below shares. Idempotent — re-running it on a live page is a no-op. */
const preamble = () => `  var w = window;
  // Reassigned on every trip rather than cached behind a guard: the source is in
  // this payload either way, so the guard saved nothing and pinned a long-lived
  // tab to whichever build first touched it. The holder is the exception — it
  // carries the aimed element from the locate trip to the act trip.
  w.__hermesActHolder = w.__hermesActHolder || {};
  w.__hermesAct = (${actInPage.toString()});
  w.__hermesWatch_fn = (${watchInPage.toString()});
  w.__hermesWatchTag = ${WATCH_TAG};
  var holder = w.__hermesActHolder;
  var act = function (a) { return w.__hermesAct(document, holder, a); };
  var watch = function (stage, label) {
    try { w.__hermesWatch_fn(document, holder, stage, label); } catch (err) {}
  };
  var wait = function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
  // Sit out a smooth scroll so the pointer is aimed at a target that has stopped
  // moving. A scroll that never started fires no scrollend, so only wait on one
  // we can actually see happening; capture catches nested scrollers, whose
  // scrollend does not bubble.
  var restAfterScroll = function () {
    return new Promise(function (resolve) {
      var sc = document.scrollingElement || document.documentElement;
      var x0 = sc ? sc.scrollLeft : 0;
      var y0 = sc ? sc.scrollTop : 0;
      requestAnimationFrame(function () {
        if (!sc || (sc.scrollLeft === x0 && sc.scrollTop === y0)) { return resolve(); }
        var done = false;
        var finish = function () {
          if (done) { return; }
          done = true;
          document.removeEventListener('scrollend', finish, true);
          clearTimeout(timer);
          resolve();
        };
        var timer = setTimeout(finish, 350);
        document.addEventListener('scrollend', finish, true);
      });
    });
  };`

/** Bring the target on screen, mark it, and report where it came to rest. */
function buildLocateScript(action: PreviewActAction, focus: boolean): string {
  const locate = { focus, kind: 'locate', ref: action.ref, selector: action.selector }

  return `(function () {
${preamble()}
  var locate = ${JSON.stringify(locate)};
  var found = act(locate);
  if (!found.success) { return Promise.resolve(JSON.stringify(found)); }
  watch('aim');
  // Arm the witnesses for the real input that is about to arrive. Without the
  // pointerdown one, a click that never reached the page is indistinguishable
  // from one the page ignored, and the agent would report success either way.
  // The pointermove one records where calibration moves LAND in the page's own
  // css pixels — the only honest mapping between the two coordinate systems
  // (see calibrate()).
  w.__hermesHit = null;
  w.__hermesCalib = [];
  document.addEventListener('pointerdown', function (e) {
    var t = e.target;
    w.__hermesHit = {
      tag: t ? t.tagName : '?',
      text: t && t.textContent ? String(t.textContent).trim().slice(0, 40) : '',
      trusted: e.isTrusted === true
    };
    w.__hermesHitEl = t;
  }, { capture: true, once: true });
  document.addEventListener('pointermove', function (e) {
    // Trusted only (#live round 6): pages dispatch their own synthetic
    // pointermoves (analytics, carousels, hover drivers), and one of those in
    // the buffer poisons the solve — round 6 saw 1.87x/-0.54y with offsets
    // that sent the pointer off-screen.
    if (w.__hermesCalib && e.isTrusted === true) {
      w.__hermesCalib.push({ x: e.clientX, y: e.clientY });
      if (w.__hermesCalib.length > 4) { w.__hermesCalib.shift() }
    }
  }, { capture: true });
  // Measure again once the scroll has stopped: real input is aimed at a fixed
  // viewport coordinate, so it has to be where the target ENDS UP.
  return restAfterScroll().then(function () {
    var settled = act(locate);
    var best = settled.success ? settled : found;
    var at = best.point;
    // Last line of defence before the pointer is sent somewhere real. An element
    // that is still outside the viewport after we scrolled to it is hidden, not
    // placed, and aiming at it would drive the cursor off into a corner and
    // click whatever happens to be under that coordinate.
    if (at && (at.x < 0 || at.y < 0 || at.x > window.innerWidth || at.y > window.innerHeight)) {
      return JSON.stringify({
        error: 'That element is still off-screen after scrolling to it, so it is hidden rather than clickable. Call elements again for what is really on the page.',
        success: false
      });
    }
    best.vw = window.innerWidth;
    return JSON.stringify(best);
  });
})()`
}

/** Put up a mark that outlives the action that made it. Every other cue on the
 *  overlay retires on a timer, which is right for narrating a click and no use
 *  at all for holding a finding on screen while the agent keeps working. */
function buildPinScript(action: PreviewActAction, label: string): string {
  const locate = { kind: 'locate', ref: action.ref, selector: action.selector }

  return `(function () {
${preamble()}
  var found = act(${JSON.stringify(locate)});
  if (!found.success) { return JSON.stringify(found); }
  watch('pin', ${JSON.stringify(label)});
  return JSON.stringify({ acted: 'pinned ' + String(found.acted || 'it').replace(/^looking at /, ''), success: true });
})()`
}

/** Freeze the whole visible field as marks. Needs a fresh inventory first, so
 *  the overlay has both the field to draw and the refs to number it by. */
function buildHoldScript(): string {
  return `(function () {
${preamble()}
  var found = act({ kind: 'elements' });
  if (!found.success) { return JSON.stringify(found); }
  watch('hold');
  return JSON.stringify({ acted: 'held the field', elements: found.elements, title: found.title, url: found.url, success: true });
})()`
}

/** Rattle through the field one box at a time. Needs a fresh inventory for the
 *  overlay to pick from, and nothing else — the page is never touched. */
function buildStrobeScript(): string {
  return `(function () {
${preamble()}
  var found = act({ kind: 'elements' });
  if (!found.success) { return JSON.stringify(found); }
  watch('strobe');
  return JSON.stringify({ acted: 'strobed the field', elements: found.elements, title: found.title, url: found.url, success: true });
})()`
}

/** Take one mark down, or — with nothing to aim at — all of them. */
function buildUnpinScript(action: PreviewActAction): string {
  const locate = { kind: 'locate', ref: action.ref, selector: action.selector }
  const one = !!(action.ref || action.selector)

  return `(function () {
${preamble()}
${
  one
    ? `  var found = act(${JSON.stringify(locate)});
  if (!found.success) { return JSON.stringify(found); }
  var gone = 'unpinned ' + String(found.acted || 'it').replace(/^looking at /, '');`
    : `  holder.aimed = null;
  var gone = 'cleared every pin';`
}
  watch('unpin');
  return JSON.stringify({ acted: gone, success: true });
})()`
}

/** Mark the hit, let the page react, and hand back a fresh inventory. */
function buildFinishScript(settleMs: number, typed?: string): string {
  // The type postcondition: after the settle, does SOME field on the page
  // actually hold the text we claim to have typed? Any field, not just the
  // active one — SPAs move focus around while suggestions load, and the
  // question is whether the keystrokes landed anywhere, not where. Absent
  // from every non-type verb, and undefined (skipped) when the rescan itself
  // threw, so the check never invents a failure the page cannot vouch for.
  const landedCheck =
    typed === undefined
      ? ''
      : `
    try {
      var want = ${JSON.stringify(typed)};
      out.landed = want === '';
      if (!out.landed) {
        var fields = document.querySelectorAll('input, textarea, [contenteditable="true"]');
        for (var i = 0; i < fields.length && i < 50; i++) {
          var f = fields[i];
          var v = typeof f.value === 'string' ? f.value : String(f.textContent || '');
          if (v.indexOf(want) !== -1) { out.landed = true; break }
        }
      }
      // Раунд 9 / Ozon: type означает ЗАМЕНУ. Буквы могли дойти (landed=true),
      // а выделение select-all — нет: в поле конкатенация, и без этой проверки
      // движок рапортовал успех. Ровный текст в ЦЕЛИ — единственное «готово».
      var aimedEl = targetEl;
      out.landedExact = !aimedEl ? undefined :
        typeof aimedEl.value === 'string' ? aimedEl.value === want :
        aimedEl.isContentEditable ? String(aimedEl.textContent || '') === want : undefined;
    } catch (err) { out.landed = undefined; out.landedExact = undefined; }`

  return `(function () {
${preamble()}
  // Снимок цели ДО оверлея: watch('strike') гасит метку и обнуляет
  // holder.aimed при отставке (watch-in-page), а hitOnTarget/landedExact
  // ниже должны видеть, ПО ЧЕМ били (#live round 9: stale-guard всегда
  // молчал, потому что читал уже погашенный aimed).
  var targetEl = holder.aimed || null;
  watch('strike');
  return wait(${settleMs}).then(function () {
    // A rescan that throws must still answer — an unresolved promise here costs
    // the whole bridge deadline.
    try {
      var out = act({ kind: 'elements' });
      watch('sweep');
      out.hit = w.__hermesHit || null;
      try {
        // Stale-layout guard (#live round 9): цель, которую резолвил locate —
        // снимок выше; получатель — в __hermesHitEl. Не-цель при честном
        // прицеле = layout сдвинулся между locate и кликом.
        var tgt = targetEl;
        var hitEl = w.__hermesHitEl;
        out.hitOnTarget = !tgt || !hitEl ? undefined :
          tgt === hitEl ||
          (tgt.contains && tgt.contains(hitEl)) ||
          (hitEl.contains && hitEl.contains(tgt));
      } catch (err) { out.hitOnTarget = undefined; }
      try {
        out.hoverHeld = targetEl && targetEl.matches ? targetEl.matches(':hover') : undefined;
      } catch (err) { out.hoverHeld = undefined; }${landedCheck}
      return JSON.stringify(out);
    } catch (err) {
      return JSON.stringify({ note: 'The page changed before it could be re-read: ' + err, success: true });
    }
  });
})()`
}

/** Светлая проба для type+submit: ровно ли текст в ЦЕЛИ — ДО Enter.
 *  Пере-resolvит цель (holder.aimed мог погаснуть отставкой метки оверлея),
 *  читает значение и отвечает одной строкой; никакого инвентаря и settle. */
function buildTypedProbeScript(action: PreviewActAction, text: string): string {
  const locate = { kind: 'locate', ref: action.ref, selector: action.selector }

  return `(function () {
${preamble()}
  return wait(80).then(function () {
    try {
      var found = act(${JSON.stringify(locate)});

      if (!found.success) { return JSON.stringify({ landedExact: undefined }) }
      var el = holder.aimed;
      var exact = !el ? undefined :
        typeof el.value === 'string' ? el.value === ${JSON.stringify(text)} :
        el.isContentEditable ? String(el.textContent || '') === ${JSON.stringify(text)} : undefined;
      return JSON.stringify({ landedExact: exact });
    } catch (err) {
      return JSON.stringify({ landedExact: undefined });
    }
  });
})()`
}

/** The no-real-input fallback: the engine both acts and reads, in one trip.
 *  Both reads mark the field — the explicit `elements` call and the re-read
 *  every other verb does on its way out — so the page is marked after every
 *  single action rather than only when the agent asks for an inventory outright.
 *  They mark it differently, though, and the difference is what each one MEANS:
 *  an outright `elements` is the agent reading the whole page, which is the
 *  moment worth showing, so it strobes. The re-read after a click is
 *  housekeeping, and strobing there would put five seconds of noise between
 *  every step of a task, so it sweeps. The two never collide: an `elements` call
 *  settles in 0ms and returns before the re-read. */
function buildScriptedScript(action: PreviewActAction, settleMs: number): string {
  return `(function () {
${preamble()}
  var result = act(${JSON.stringify(action)});
  ${
    action.kind === 'elements'
      ? "if (result.success) { watch('strobe'); }"
      : ''
  }
  if (!result.success || ${settleMs} <= 0) { return Promise.resolve(JSON.stringify(result)); }
  return wait(${settleMs}).then(function () {
    try {
      var after = act({ kind: 'elements' });
      watch('sweep');
      result.elements = after.elements;
      result.url = after.url;
      result.title = after.title;
    } catch (err) {
      result.note = 'The page changed before it could be re-read: ' + err;
    }
    return JSON.stringify(result);
  });
})()`
}

/** The outcome of one round trip into the page. `silent` is its own case on
 *  purpose: a page that stops answering mid-action is navigating, whereas one
 *  that answers with nothing is broken, and the agent needs to hear the
 *  difference. */
type Trip = { error: string; kind: 'failed' } | { kind: 'answered'; result: PreviewActResult } | { kind: 'silent' }

async function runJson(run: PreviewScriptRunner, code: string): Promise<Trip> {
  const raw = await Promise.race([
    run(code).catch((error: unknown) => new Error(String(error))),
    new Promise<undefined>(resolve => setTimeout(resolve, ACT_TIMEOUT_MS))
  ])

  if (raw === undefined) {
    return { kind: 'silent' }
  }

  if (raw instanceof Error) {
    // A rejection fired as the document dies mid-call (submit navigated away)
    // is NAVIGATION, not refusal — the false-negative class of round 2; a
    // transport that shifts timing by milliseconds exposes it, so resolve it
    // by asking the page itself: a guest that cannot even answer a ping is
    // gone, and gone means it probably navigated.
    const ping = await Promise.race([
      run('1').catch(() => new Error('ping-rejected')),
      new Promise<undefined>(resolve => setTimeout(resolve, 400))
    ])

    if (ping === undefined || ping instanceof Error) {
      return { kind: 'silent' }
    }

    return { error: 'The page rejected the action: ' + raw.message, kind: 'failed' }
  }

  if (typeof raw !== 'string' || !raw) {
    return { error: 'The page did not answer the action.', kind: 'failed' }
  }

  return { kind: 'answered', result: JSON.parse(raw) as PreviewActResult }
}

/** Past tense of the verb the agent asked for, against what it actually hit. */
function describeDone(action: PreviewActAction, target: string): string {
  if (action.kind === 'type') {
    return 'typed into ' + target + (action.submit ? ' and submitted' : '')
  }

  if (action.kind === 'press') {
    return 'pressed ' + (action.key || '') + ' on ' + target
  }

  if (action.kind === 'hover') {
    return 'hovered over ' + target
  }

  return 'clicked ' + target
}

/** The affine mapping from page css pixels to the input channel's coordinates,
 *  solved from two probe moves. Null = no calibration available, aim as-is. */
interface Calibration {
  ox: number
  oy: number
  sx: number
  sy: number
}

/** Apply the solved mapping to a page-space point. */
function toInput(point: { x: number; y: number }, calib: Calibration | null): { x: number; y: number } {
  if (!calib) {
    return point
  }

  return { x: Math.round((point.x - calib.ox) / calib.sx), y: Math.round((point.y - calib.oy) / calib.sy) }
}

/** Solve the css→input mapping empirically, per action (#live round 4).
 *
 * The page measures targets in ITS css pixels; sendInputEvent aims in the
 * webview element's own space; and the two agree only while every zoom along
 * the chain is exactly 1. A saved window zoom (⌘-/⌘+, zoom-state), a desktop
 * layout squeezed into a narrow pane, a Retina DPR — any of them shifts the
 * mapping, and clicks start landing up- or down-left of their targets while
 * every scripted read-back keeps saying the element is visible and fine.
 * Guessing a formula (guest innerWidth vs element width, a zoom factor) fixes
 * one machine and breaks the next; instead the PAGE reports where two probe
 * moves actually landed (the pointermove witness the locate trip arms), and
 * the two (input → css) samples solve scale and offset for whatever the
 * current resize/zoom/navigation happens to be. Recomputed every action, so
 * nothing can go stale.
 *
 * The probes run BEFORE the target glide, so the no-script-between-click-and-
 * keystrokes invariant of round 3 holds: script (locate) → probes + read →
 * input. Mouse moves survive a preceding script round-trip — focus is a
 * keyboard concern. */
/** Gap between probe moves (#live round 5): two mouseMoves sent back-to-back
 *  coalesce into a single pointermove in Chromium's input pipeline, the witness
 *  records one sample, the solve degenerates and silently falls back to
 *  unscaled aiming — which is exactly what round 5 observed. A frame's gap
 *  keeps them distinct; the warm-up first move also gives the guest a pointer
 *  "entry" so the very first move is not swallowed. */
const PROBE_GAP_MS = 24

async function calibrate(run: PreviewScriptRunner, input: PreviewInputHandle): Promise<Calibration | null> {
  const size = input.viewSize?.()

  if (!size || size.width < 40 || size.height < 40) {
    return null
  }

  const a = { x: Math.round(size.width * 0.3), y: Math.round(size.height * 0.3) }
  const b = { x: Math.round(size.width * 0.7), y: Math.round(size.height * 0.7) }
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

  // Warm-up (enter the viewport somewhere harmless), then the two probes,
  // each separated by a gap so the pipeline does not coalesce them.
  input.send({ type: 'mouseMove', x: 2, y: 2 })
  await sleep(PROBE_GAP_MS)
  input.send({ type: 'mouseMove', x: a.x, y: a.y })
  await sleep(PROBE_GAP_MS)
  input.send({ type: 'mouseMove', x: b.x, y: b.y })
  await sleep(PROBE_GAP_MS)

  const trip = await runJson(
    run,
    `(function () {
${preamble()}
  var moves = (w.__hermesCalib || []).slice(-2);
  return JSON.stringify({ moves: moves });
})()`
  )

  if (trip.kind !== 'answered') {
    return null
  }

  const [one, two] = (trip.result as { moves?: Array<{ x: number; y: number }> }).moves ?? []

  if (!one || !two) {
    return null
  }

  const sx = (two.x - one.x) / (b.x - a.x)
  const sy = (two.y - one.y) / (b.y - a.y)

  // A degenerate solve must not become a divide-by-almost-zero aiming the
  // pointer off-screen — and neither must a POISONED one (#live round 6:
  // 1.87x/-0.54y sailed through the old |s|>0.05 check and threw the pointer
  // past the viewport). The transform between two viewports of the same page
  // is a positive scale in human range; anything else means the samples are
  // not from our probes, so aim unscaled and let the miss-verdict catch it.
  const sane = (s: number) => Number.isFinite(s) && s >= 0.3 && s <= 3.0

  if (!sane(sx) || !sane(sy)) {
    return null
  }

  return { ox: one.x - a.x * sx, oy: one.y - a.y * sy, sx, sy }
}

/** Look at the target, walk the pointer over, and act on it for real. */
async function driveAction(
  run: PreviewScriptRunner,
  input: PreviewInputHandle,
  action: PreviewActAction
): Promise<PreviewActResult> {
  // A key press must not be preceded by a click — that would activate the
  // control rather than type into it — so the page hands it focus instead.
  const trip = await runJson(run, buildLocateScript(action, action.kind === 'press'))

  if (trip.kind === 'failed') {
    return { error: trip.error, success: false }
  }

  if (trip.kind === 'silent') {
    // Silence after the pointer has been sent can be a navigation tearing the
    // document down. Silence here is earlier: locate never returned, so no
    // input was sent.
    return { error: UNANSWERED, success: false }
  }

  const found = trip.result

  if (!found.success) {
    return found
  }

  if (!found.point) {
    return { error: 'Could not work out where that element is on screen.', success: false }
  }

  // Solve css→input for THIS action, then aim in the input's own coordinates
  // (#live round 4: unscaled aiming hit the element above the target).
  const calib = await calibrate(run, input)

  await glideTo(input, toInput(found.point, calib))

  if (action.kind === 'click') {
    await clickAt(input)
  } else if (action.kind === 'type') {
    if (found.typable === false) {
      return {
        error: `${String(found.acted || 'That').replace(/^looking at /, '')} is not a text field, so typing into it would only select the text under the pointer. Click it if it opens one, then type into that.`,
        success: false
      }
    }

    input.focus()
    await clickAt(input)
    // Select-all inside the now-focused field, so typing replaces what is
    // there the way it would for a person — through the platform's real
    // select-all chord. NOT a triple-click (a pointer gesture grabs the
    // paragraph under the cursor) and NOT a script-side selection: the
    // executeJavaScript round-trip between the click and the keystrokes broke
    // char delivery entirely (#live round 3). The honest answer about whether
    // the text landed comes from the finish script's `landed` check, which
    // runs after every input is already out.
    await selectAll(input)
    await typeText(input, action.text ?? '')

    if (action.submit) {
      // Проверка ДО разрушительного Enter (#live round 11 / Ozon: клик ставит
      // каретку в середину непустого поля, реальный ввод вставляет у каретки,
      // и submit уносит страницу с мусорным запросом РАНЬШЕ finish-проверки
      // landedExact). Не ровно — чиним in-page заменой, и только потом Enter.
      const probe = await runJson(run, buildTypedProbeScript(action, action.text ?? ''))

      if (probe.kind === 'answered' && (probe.result as { landedExact?: boolean }).landedExact === false) {
        await runJson(run, buildScriptedScript({ ...action, kind: 'type' }, 0))
      }

      await pressKey(input, 'Enter')
    }
  } else if (action.kind === 'press') {
    // Enter на кнопке — это АКТИВАЦИЯ, а не текстовый ввод: синтетический
    // Enter не активирует нативные кнопки (#live round 9: модалка DDG съела
    // Enter, success без эффекта). Указатель уже на цели — жмём по-настоящему.
    const key = action.key || 'Enter'
    const targetName = String(found.acted || '')

    if (key === 'Enter' && /\bbutton\b/i.test(targetName)) {
      await clickAt(input)
    } else {
      input.focus()
      await pressKey(input, key)
    }
  } else if (action.kind === 'hover') {
    // hover is the glide and nothing else — the pointer is already sitting on
    // the target, which is the whole request. But a menu that unfolds on a
    // CSS transition needs the pointer HELD there before the re-inventory,
    // or the fresh element list arrives before the menu exists (#live
    // round 9: Wikipedia «Инструменты»).
    await wait(HOVER_DWELL_MS)
  }

  const target = String(found.acted || '').replace(/^looking at /, '')

  const after = await runJson(
    run,
    buildFinishScript(SETTLE_MS, action.kind === 'type' ? action.text ?? '' : undefined)
  )

  const acted = describeDone(action, target)

  // The action itself already happened as real input, so a page that will not
  // answer the read-back is a page that navigated — never a failed click.
  if (after.kind !== 'answered') {
    return { acted, note: NAVIGATED, success: true }
  }

  const { hit, hitOnTarget, hoverHeld, landed, landedExact, ...result } = after.result as PreviewActResult & {
    hit?: { tag: string; text?: string; trusted: boolean } | null
    hitOnTarget?: boolean
    hoverHeld?: boolean
    landed?: boolean
    landedExact?: boolean
  }

  // Stale-layout guard (#live round 9: Wikipedia ToC раскрылся между кликами и
  // сдвинул список; Ozon-лента сдвигается ленивыми картинками). Прицел честный,
  // но pointerdown принял НЕ цель и не её потомок — позиция из locate протухла.
  // Один повтор по свежей позиции; повторный промах — честная ошибка.
  if (action.kind === 'click' && hitOnTarget === false) {
    const reTrip = await runJson(run, buildLocateScript(action, false))

    if (reTrip.kind === 'answered' && reTrip.result.success && reTrip.result.point) {
      const reCalib = await calibrate(run, input)

      await glideTo(input, toInput(reTrip.result.point, reCalib))
      await clickAt(input)

      const retried = await runJson(run, buildFinishScript(SETTLE_MS))

      if (retried.kind !== 'answered') {
        return { acted, note: NAVIGATED, success: true }
      }

      const reOut = retried.result as PreviewActResult & {
        hit?: { tag: string; text?: string; trusted: boolean } | null
        hitOnTarget?: boolean
      }
      const { hit: reHit, hitOnTarget: reOnTarget, ...reResult } = reOut

      if (reOnTarget !== false) {
        return {
          ...reResult,
          acted,
          note: [
            're-aimed after the layout shifted between locate and click',
            hitNote(reHit),
            aimNote(reCalib)
          ]
            .filter(Boolean)
            .join(' '),
          success: true
        }
      }

      return {
        ...reResult,
        acted,
        error:
          `The click landed on ${reHit ? reHit.tag : 'something else'} — the page keeps shifting under ` +
          'the target. Let it settle (a small scroll), call elements again, then click.',
        success: false
      }
    }
    // Повторный locate цели не нашёл — обычные ветки ниже ответят честно.
  }

  // The witness the locate trip armed. No record means the input never reached
  // the document, which the agent must hear about — every other signal here
  // travels on the script channel and would report success regardless.
  if (!hit && CLICKS.indexOf(action.kind) !== -1) {
    // One thing can legitimately eat the witness: a submit that navigated.
    // The witness dies with the document that armed it, so the finish script
    // answers from the NEW page, where no pointer ever landed — exactly the
    // shape of a swallowed click. The URL is what tells them apart: it moved,
    // the action landed (and its effects are the new page). Reporting the
    // navigation as failure sends the model retrying an action that already
    // happened (#live 14.10: type+submit on Google "succeeded" into a false
    // negative, then would have typed the query twice).
    const navigatedAway = typeof result.url === 'string' && typeof found.url === 'string' && result.url !== found.url

    if (navigatedAway) {
      return { ...result, acted, note: NAVIGATED, success: true }
    }

    return {
      ...result,
      error: 'The pointer input never reached the page, so nothing was ' + acted.split(' ')[0] + '.',
      success: false
    }
  }

  // The miss verdict for clicks (#live round 6: a garbage solve sent the
  // pointer past the viewport and the pointerdown landed on the page root).
  // HTML/BODY as the receiver is an unambiguous miss — no control is the page
  // background. Same recovery pattern typing already proved: one retry through
  // the engine's in-page activation (pointer/mouse replay + el.click()), which
  // does not care about the aim at all, and an honest note about the path.
  if (action.kind === 'click' && hit && (hit.tag === 'HTML' || hit.tag === 'BODY')) {
    const retry = await runJson(run, buildScriptedScript({ ...action, kind: 'click' }, SETTLE_MS))

    if (retry.kind === 'answered' && retry.result && retry.result.success) {
      return {
        ...retry.result,
        acted,
        note:
          'Clicked through the in-page fallback: the pointer missed and landed on the page background ' +
          '(the aim was off for this action), so the activation was synthetic instead of real input.',
        success: true
      }
    }

    return {
      ...result,
      acted,
      error:
        'The pointer missed the target — the pointerdown landed on the page background. ' +
        'Scroll the target into view and call elements for fresh refs, then click again.',
      success: false
    }
  }

  // The type postcondition. `landed === false` means the keystrokes were sent
  // and the page answered, yet no field on it holds the text — the exact
  // shape of the round-3 regression, where every type answered success into
  // an empty field and the model built further steps on an imagined page.
  // `undefined` (rescan threw, or an older pane without the check) keeps the
  // historical answer rather than inventing a failure.
  if (action.kind === 'type' && (landed === false || landedExact === false)) {
    // #live раунд 11 (зеркало CDP-пути): landedExact=false при landed=true —
    // страница пересоздала поле между вводом и чтением, прицельный узел снят
    // и читается пустым, а текст живёт в новом узле. Один повтор чтения
    // свежим resolve (та же проба, что до submit); подтвердился — success без
    // репара, только тогда репар.
    if (landedExact === false && landed !== false) {
      const reprobed = await runJson(run, buildTypedProbeScript(action, action.text ?? ''))

      if (reprobed.kind === 'answered' && (reprobed.result as { landedExact?: boolean }).landedExact === true) {
        return {
          ...result,
          acted,
          note: 'The page rebuilt the field while typing; the text holds in the recreated node.',
          success: true
        }
      }
    }

    // Last resort (#live round 5): real keystrokes need the field FOCUSED,
    // which needs the aim — and on pages where the aim still misses, the
    // engine's in-page typing (prototype value setter + proper input events,
    // the #98048 upgrades) does not care about coordinates at all. Try it
    // once, and say plainly which path did the typing.
    const retry = await runJson(run, buildScriptedScript({ ...action, kind: 'type' }, SETTLE_MS))

    if (retry.kind === 'answered' && retry.result && retry.result.success) {
      return {
        ...retry.result,
        acted,
        note:
          'Typed through the in-page fallback: the pointer could not focus the field (the aim is off on ' +
          'this page), so the text was set by script events instead of keystrokes.',
        success: true
      }
    }

    return {
      ...result,
      acted,
      error:
        'The keystrokes were sent but no field on the page ended up holding the text — it did not land. ' +
        'The pane may have lost keyboard focus; click the field and type once more, or read_preview to see the real state.',
      success: false
    }
  }

  const hoverNote =
    action.kind === 'hover' && hoverHeld === false
      ? 'the pointer is on the target but :hover did not hold — this menu may open on click instead'
      : undefined

  return {
    ...result,
    acted,
    note: [hitNote(hit), aimNote(calib), hoverNote].filter(Boolean).join(' '),
    success: true
  }
}

/** The solved aim as one terse telemetry line (#live round 5 asked for it):
 *  seeing sx/sy/ox/oy in the transcript tells the next round whether the
 *  calibration solved anything at all and whether the numbers are sane. */
function aimNote(calib: Calibration | null): string | undefined {
  return calib
    ? `aim ${calib.sx.toFixed(2)}x/${calib.sy.toFixed(2)}y +${Math.round(calib.ox)}/+${Math.round(calib.oy)}`
    : undefined
}

/** Flag a click the overlay intercepted, which would otherwise look like a page
 *  that simply ignored it — and, for any other receiver, say WHICH element the
 *  pointerdown actually landed on (#live round 4's evidence channel: the
 *  tester clicked «Поиск» and the header's «Внешний вид» opened; this note is
 *  how the next round sees that from the transcript alone). */
function hitNote(hit?: { tag: string; text?: string; trusted: boolean } | null): string | undefined {
  if (!hit) {
    return undefined
  }

  if (hit.tag === 'HERMES-WATCH') {
    return 'The action overlay intercepted the click instead of the page.'
  }

  const what = hit.text ? `${hit.tag} “${hit.text}”` : hit.tag

  return `The pointerdown landed on ${what}.`
}

/** How far a screenful is, whether there is anywhere to go, and a spot to wheel
 *  over — the renderer cannot see the guest viewport to work any of it out. */
function buildScrollAnchorScript(): string {
  return `(function () {
${preamble()}
  var sc = document.scrollingElement || document.documentElement;
  var track = sc.clientHeight || window.innerHeight;
  return Promise.resolve(JSON.stringify({
    page: Math.round(window.innerHeight * 0.9),
    point: { x: Math.round(window.innerWidth / 2), y: Math.round(track / 2) },
    span: sc.scrollHeight - track,
    success: true
  }));
})()`
}

/** Scroll the page the way a hand does — wheel it. The scripted path calls
 *  `scrollBy`, which moves the page without the page ever seeing an input
 *  event, so scroll-linked headers, reveal animations and infinite-scroll
 *  loaders all stay asleep through a scroll that looked like it happened. */
async function driveScroll(
  run: PreviewScriptRunner,
  input: PreviewInputHandle,
  action: PreviewActAction,
): Promise<PreviewActResult> {
  const far = action.amount ?? 0

  const trip = await runJson(
    run,
    buildScrollAnchorScript()
  )

  if (trip.kind === 'failed') {
    return { error: trip.error, success: false }
  }

  if (trip.kind === 'silent') {
    return { acted: 'scrolled', note: NAVIGATED, success: true }
  }

  const anchor = trip.result as PreviewActResult & { page?: number; span?: number }

  if (!anchor.span) {
    return { ...anchor, acted: 'scrolled the page', note: 'The page has nothing to scroll — it all fits already.' }
  }

  // A person does not move the mouse to scroll; the wheel turns wherever their
  // hand already is. Only send it somewhere if it has never been anywhere —
  // and the wheel, too, aims in the input's own coordinates (#live round 4).
  if (!pointerPlaced() && anchor.point) {
    const calib = await calibrate(run, input)

    await glideTo(input, toInput(anchor.point, calib))
  }

  await wheelBy(input, action.amount ?? anchor.page ?? 600)

  const after = await runJson(run, buildFinishScript(SETTLE_MS))

  if (after.kind !== 'answered') {
    return { acted: 'scrolled the page', note: NAVIGATED, success: true }
  }

  return { ...after.result, acted: 'scrolled the page', success: true }
}

/** Run one action against the ACTIVE preview tab's page. `kind` is a bare
 *  string: the verb arrives off the wire, and the history ones never reach
 *  the in-page engine. */
export async function actOnActivePreview(
  action: Omit<PreviewActAction, 'kind'> & { kind: string }
): Promise<PreviewActResult> {
  return actOnPreviewTab(undefined, action)
}

/** Фаза 5.2-3 (вкладки): то же, но в КОНКРЕТНОЙ вкладке по её id. `tabId`
 *  undefined = прежняя семантика «активная вкладка» (все старые вызовы).
 *  Фоновые вкладки живы — pane mirror держит их панели смонтированными, так
 *  что реестры per-tabId резолвятся и без переключения панели. */
export async function actOnPreviewTab(
  tabId: string | undefined,
  action: Omit<PreviewActAction, 'kind'> & { kind: string }
): Promise<PreviewActResult> {
  const nav = NAV_ACTIONS.find(verb => verb === action.kind)

  if (nav) {
    const handle = tabId ? previewNavFor(tabId) : activePreviewNav()

    if (!handle) {
      return { error: tabId ? `tab ${tabId} has no live pane (closed or not mounted yet)` : NOTHING_OPEN, success: false }
    }

    handle[nav]()

    // Navigation is fire-and-forget through the webview; the new document has
    // its own refs, so the agent has to re-inventory either way.
    return { acted: nav, note: 'Page is loading — call elements to see what is on it.', success: true }
  }

  const run = tabId ? previewScriptRunnerFor(tabId) : activePreviewScriptRunner()

  if (!run) {
    return { error: tabId ? `tab ${tabId} has no live pane (closed or not mounted yet)` : NOTHING_OPEN, success: false }
  }

  const typed = action as PreviewActAction

  // Annotation, not interaction: nothing is clicked, nothing settles, and the
  // page is not re-read, so these skip the whole act-then-inventory path.
  if (typed.kind === 'pin' || typed.kind === 'unpin' || typed.kind === 'hold' || typed.kind === 'strobe') {
    const mark =
      typed.kind === 'hold'
        ? buildHoldScript()
        : typed.kind === 'strobe'
          ? buildStrobeScript()
          : typed.kind === 'pin'
            ? buildPinScript(typed, typed.text || '')
            : buildUnpinScript(typed)

    const trip = await runJson(run, mark)

    if (trip.kind === 'failed') {
      return { error: trip.error, success: false }
    }

    return trip.kind === 'answered' ? trip.result : { acted: typed.kind, note: NAVIGATED, success: true }
  }

  const input = tabId ? previewInputFor(tabId) : activePreviewInput()

  if (input && DRIVEN.indexOf(typed.kind) !== -1) {
    return driveAction(run, input, typed)
  }

  // A plain page scroll is a wheel gesture. Jumping to an end is not — no hand
  // wheels to the bottom of a long article — so `to` stays a scripted glide.
  const plain = typed.kind === 'scroll' && !typed.to && !typed.ref && !typed.selector

  if (plain && input) {
    return driveScroll(run, input, typed)
  }

  const settle = typed.kind === 'elements' ? 0 : SETTLE_MS
  const scripted = await runJson(run, buildScriptedScript(typed, settle))

  if (scripted.kind === 'failed') {
    return { error: scripted.error, success: false }
  }

  // The action almost certainly landed — a page that stops answering right
  // after a click is one that navigated. Say so instead of failing it.
  return scripted.kind === 'silent' ? { acted: typed.kind, note: NAVIGATED, success: true } : scripted.result
}

// Self-accept so an edit here, or to the in-page sources this module
// stringifies, doesn't reload the whole renderer out from under a live session.
// The bridge re-requests this module per action in dev, so it picks the change
// up without one (see loadPreviewEngine in gateway-event/desktop-bridge.ts).
if (import.meta.hot) {
  import.meta.hot.accept()
}
