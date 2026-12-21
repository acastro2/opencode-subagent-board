// Subagent board for the OpenCode TUI sidebar.
//
// Draws the child sessions of the session on screen as a small animated board:
// a scanner bar while any subagent runs, then one two-line block per subagent.
// The data shaping and the colours live in ./logic.js (pure, no renderer).

import { appendFileSync } from "node:fs"
import { BoxRenderable, RGBA, TextAttributes, TextRenderable } from "@opentui/core"
import {
  agentHue,
  elapsedLevel,
  formatCost,
  formatElapsed,
  formatTokens,
  laneHue,
  mix,
  rowsOf,
  scanner,
  spinnerFrame,
  summaryOf,
  truncateEnd,
} from "./logic.js"

const LOG = "/tmp/opencode-subagent-board.log"
const BAR_CELLS = 24
const BAR_DIM = "#334155"
const MAX_ROWS = 8
const FAST_MS = 100
const SLOW_MS = 1000
const PULSE_MS = 1600
const PULSE_STEP_MS = 200
/** Finished rows ease toward the muted text colour over this long, to this depth. */
const FADE_MS = 120_000
const FADE_DEPTH = 0.7
const FADE_STEPS = 24

function debug(line) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // A log that cannot be written must never break the TUI.
  }
}

const hexCache = new Map()
function hex(value) {
  let color = hexCache.get(value)
  if (!color) {
    color = RGBA.fromHex(value)
    hexCache.set(value, color)
  }
  return color
}

export default {
  id: "opencode.subagent-board",
  setup(context) {
    const renderer = context.renderer
    let sessionID
    let timer
    let tick = 0
    let rows = []
    let signature = ""
    let barStatic = false
    let stopped = false
    /** Session id → last seen state, to spot running → finished. */
    const previous = new Map()
    /** Session id → time the finish pulse began. */
    const pulses = new Map()
    /** Row views for the rows on screen, in order. */
    let views = []

    // ---- fixed parts --------------------------------------------------

    function text(content, fg, options = {}) {
      return new TextRenderable(renderer, {
        content,
        height: 1,
        wrapMode: "none",
        truncate: true,
        flexShrink: 0,
        fg,
        ...options,
      })
    }

    /** Text that yields to the row width, so the layout cuts it at the edge. */
    function flexible(content, fg) {
      return text(content, fg, { flexGrow: 1, flexShrink: 1, minWidth: 0 })
    }

    // The host destroys the slot's nodes when the sidebar unmounts (for example
    // on a visit to a child session), so every mount builds a fresh tree.
    let container, summary, barBox, cells, body, more

    function barCount() {
      const w = Math.floor(barBox?.width || 0)
      return w > 0 ? w : BAR_CELLS
    }

    function syncBarCells(count) {
      if (!barBox || barBox.isDestroyed || cells.length === count) return
      for (const cell of cells) {
        barBox.remove(cell)
        cell.destroy?.()
      }
      cells = []
      for (let i = 0; i < count; i++) {
        const cell = text("━", hex(BAR_DIM), { width: 1 })
        cells.push(cell)
        barBox.add(cell)
      }
      barStatic = false
    }

    function mount() {
      container = new BoxRenderable(renderer, {
        flexDirection: "column",
        flexShrink: 0,
        width: "100%",
        marginTop: 1,
        visible: false,
      })

      const title = text("SUBAGENTS", context.theme.text.base, { attributes: TextAttributes.BOLD })
      summary = flexible("", context.theme.text.muted)
      const header = new BoxRenderable(renderer, { flexDirection: "row", gap: 1, width: "100%", flexShrink: 0 })
      header.add(title)
      header.add(summary)
      container.add(header)

      barBox = new BoxRenderable(renderer, {
        flexDirection: "row",
        width: "100%",
        flexShrink: 0,
        height: 1,
        overflow: "hidden",
      })
      cells = []
      syncBarCells(barCount())
      barBox.onSizeChange = () => {
        if (!live() || barBox.isDestroyed) return
        const count = barCount()
        if (count === cells.length) return
        syncBarCells(count)
        paintBar(rows.some((row) => row.state === "running"))
        process.nextTick(() => {
          if (live() && !barBox.isDestroyed) barBox.requestRender?.()
        })
      }
      container.add(barBox)

      body = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", flexShrink: 0 })
      container.add(body)

      more = text("", context.theme.text.muted, { width: "100%" })
      more.visible = false
      container.add(more)

      views = []
      signature = ""
      barStatic = false
    }

    const live = () => container && !container.isDestroyed
    mount()

    // ---- helpers ------------------------------------------------------

    function stateColor(state) {
      const feedback = context.theme.text.feedback
      if (state === "succeeded") return feedback.success.base
      if (state === "failed") return feedback.error.base
      if (state === "interrupted") return feedback.warning.base
      return context.theme.text.muted
    }

    function glyphOf(row) {
      if (row.state === "running") return { glyph: spinnerFrame(tick), color: hex(laneHue(row.model.lane)) }
      const glyph =
        row.state === "succeeded" ? "✓" : row.state === "failed" ? "✗" : row.state === "interrupted" ? "◼" : "·"
      const color = stateColor(row.state)
      const startedAt = pulses.get(row.id)
      if (startedAt !== undefined) {
        const age = Date.now() - startedAt
        if (age < PULSE_MS) {
          return {
            glyph,
            color: Math.floor(age / PULSE_STEP_MS) % 2 === 0 ? hex(laneHue(row.model.lane)) : color,
          }
        }
        pulses.delete(row.id)
      }
      return { glyph, color }
    }

    /** 0 while running, then eases to FADE_DEPTH, quantised so fg changes stay rare. */
    function fadeOf(row, now) {
      if (row.state === "running") return 0
      const time = context.data.session.get(row.id)?.time
      const done = time?.idle ?? time?.updated
      if (!done) return 0
      const t = Math.min(1, Math.max(0, (now - done) / FADE_MS))
      const eased = 1 - (1 - t) * (1 - t)
      return Math.round(eased * FADE_STEPS) / FADE_STEPS
    }

    /** Blend toward muted. A terminal-default colour has no RGB, so it is left as is. */
    function dim(color, amount) {
      const muted = context.theme.text.muted
      if (amount <= 0 || color?.intent !== "rgb" || muted?.intent !== "rgb") return color
      const k = amount * FADE_DEPTH
      return RGBA.fromValues(
        color.r + (muted.r - color.r) * k,
        color.g + (muted.g - color.g) * k,
        color.b + (muted.b - color.b) * k,
        color.a,
      )
    }

    function chipOf(row) {
      const { name, effort, personal } = row.model
      const base = personal ? `${name}·personal` : name
      return effort ? `${base}·${effort}` : base
    }

    function elapsedColor(row) {
      const level = elapsedLevel(row.elapsedMs, row.state)
      if (level === "alert") return context.theme.text.feedback.error.base
      if (level === "warn") return context.theme.text.feedback.warning.base
      return context.theme.text.muted
    }

    function fitTitle(view) {
      const rowWidth = Math.floor(view.line1.width || 0)
      if (rowWidth <= 0) {
        setText(view.titleText, view.title)
        return
      }
      const free = rowWidth - view.indent - view.agentLen - 3
      setText(view.titleText, truncateEnd(view.title, free))
    }

    function setText(node, content) {
      if (node.__last === content) return
      node.__last = content
      node.content = content
    }

    function setFg(node, color) {
      if (node.__fg === color) return
      node.__fg = color
      node.fg = color
    }

    function navigate(id) {
      try {
        context.ui.router.navigate({ type: "session", sessionID: id })
      } catch (error) {
        debug(`navigate failed: ${error?.message ?? error}`)
      }
    }

    function buildView(row) {
      const block = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", flexShrink: 0 })
      const id = row.id
      block.onMouseDown = () => navigate(id)

      const indent = 2 * Math.max(0, row.depth - 1)
      const line1 = new BoxRenderable(renderer, {
        flexDirection: "row",
        gap: 1,
        width: "100%",
        flexShrink: 0,
        paddingLeft: indent,
      })
      const glyph = text("·", context.theme.text.muted, { width: 1 })
      const agent = text(row.agent, hex(agentHue(row.agent)), { attributes: TextAttributes.BOLD })
      const titleText = flexible(row.title, context.theme.text.base)
      line1.add(glyph)
      line1.add(agent)
      line1.add(titleText)

      const line2 = new BoxRenderable(renderer, {
        flexDirection: "row",
        justifyContent: "space-between",
        gap: 1,
        width: "100%",
        flexShrink: 0,
        paddingLeft: indent + 2,
      })
      const chip = text(chipOf(row), hex(laneHue(row.model.lane)), { flexShrink: 1, minWidth: 0 })
      const stats = new BoxRenderable(renderer, { flexDirection: "row", gap: 1, flexShrink: 0 })
      const costCol = text("", context.theme.text.muted, { width: 6 })
      const elapsedCol = text("", context.theme.text.muted, { width: 5 })
      const tokensCol = text("", context.theme.text.muted, { width: 6 })
      stats.add(costCol)
      stats.add(elapsedCol)
      stats.add(tokensCol)
      line2.add(chip)
      line2.add(stats)

      block.add(line1)
      block.add(line2)
      const view = {
        id,
        block,
        line1,
        indent,
        agentLen: row.agent.length,
        title: row.title,
        glyph,
        agent,
        titleText,
        chip,
        costCol,
        elapsedCol,
        tokensCol,
        fade: -1,
      }
      line1.onSizeChange = () => {
        if (!live() || view.line1.isDestroyed) return
        fitTitle(view)
        process.nextTick(() => {
          if (live() && !view.titleText.isDestroyed) view.titleText.requestRender?.()
        })
      }
      return view
    }

    function clearBody() {
      for (const view of views) {
        body.remove(view.block)
        view.block.destroy?.()
      }
      views = []
    }

    function rebuild(shown) {
      clearBody()
      for (const row of shown) {
        const view = buildView(row)
        views.push(view)
        body.add(view.block)
      }
    }

    // ---- per tick -----------------------------------------------------

    function readRows() {
      const id = sessionID
      if (!id) return []
      const root = context.data.session.root(id)
      const ids = context.data.session.family(root) ?? []
      const sessions = ids.map((familyID) => context.data.session.get(familyID)).filter(Boolean)
      return rowsOf(sessions, root, (statusID) => context.data.session.status(statusID), Date.now())
    }

    function trackFinish(list) {
      const now = Date.now()
      for (const row of list) {
        const was = previous.get(row.id)
        if (was === "running" && (row.state === "succeeded" || row.state === "failed")) pulses.set(row.id, now)
        previous.set(row.id, row.state)
      }
    }

    function summaryText(sum) {
      const parts = []
      if (sum.running > 0) parts.push(`${sum.running} running`)
      if (sum.done > 0) parts.push(`${sum.done} done`)
      if (sum.failed > 0) parts.push(`${sum.failed} failed`)
      const idle = sum.total - sum.running - sum.done - sum.failed
      if (idle > 0) parts.push(`${idle} idle`)
      if (sum.cost > 0) parts.push(formatCost(sum.cost))
      return parts.join(" · ")
    }

    function paintBar(running) {
      syncBarCells(barCount())
      if (!running) {
        if (barStatic) return
        barStatic = true
        for (const cell of cells) setFg(cell, hex(BAR_DIM))
        return
      }
      barStatic = false
      // rowsOf sorts running rows newest first.
      const lane = rows.find((row) => row.state === "running")?.model.lane ?? "other"
      const count = cells.length
      const wave = scanner(count, tick)
      const accent = laneHue(lane)
      for (let i = 0; i < count; i++) {
        const [r, g, b] = mix(BAR_DIM, accent, wave[i] ?? 0)
        const color = RGBA.fromValues(r, g, b, 1)
        cells[i].fg = color
      }
    }

    function render() {
      // Unmounted: wait for the next slot render to build a fresh tree.
      if (!live()) return
      rows = readRows()
      trackFinish(rows)

      if (rows.length === 0) {
        if (container.visible) container.visible = false
        if (views.length) clearBody()
        signature = ""
        return
      }
      if (!container.visible) container.visible = true

      const shown = rows.slice(0, MAX_ROWS)
      const next = shown.map((row) => `${row.id}:${row.state}`).join("|")
      if (next !== signature) {
        signature = next
        rebuild(shown)
      }

      const sum = summaryOf(rows)
      setText(summary, summaryText(sum))
      paintBar(sum.running > 0)

      const now = Date.now()
      for (let i = 0; i < views.length; i++) {
        const view = views[i]
        const row = shown[i]
        const { glyph, color } = glyphOf(row)
        // The pulse shows at full strength; the fade starts once it ends.
        const fade = pulses.has(row.id) ? 0 : fadeOf(row, now)
        setText(view.glyph, glyph)
        setFg(view.glyph, fade > 0 ? dim(color, fade) : color)
        if (fade !== view.fade) {
          view.fade = fade
          setFg(view.agent, dim(hex(agentHue(row.agent)), fade))
          setFg(view.titleText, dim(context.theme.text.base, fade))
          setFg(view.chip, dim(hex(laneHue(row.model.lane)), fade))
        }
        const elapsedFg = elapsedColor(row)
        setFg(view.elapsedCol, fade > 0 ? dim(elapsedFg, fade) : elapsedFg)
        view.title = row.title
        fitTitle(view)
        setText(view.chip, chipOf(row))
        setText(view.costCol, (row.cost > 0 ? formatCost(row.cost) : "").padStart(6))
        setText(view.elapsedCol, formatElapsed(row.elapsedMs).padStart(5))
        setText(view.tokensCol, `${formatTokens(row.tokensOut)}↑`.padStart(6))
      }

      const hidden = rows.length - shown.length
      if (hidden > 0) {
        setText(more, `+${hidden} more`)
        more.visible = true
      } else if (more.visible) {
        more.visible = false
      }
    }

    function animating() {
      if (rows.some((row) => row.state === "running")) return true
      return pulses.size > 0
    }

    function schedule() {
      if (stopped) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(step, animating() ? FAST_MS : SLOW_MS)
      timer.unref?.()
    }

    function step() {
      timer = undefined
      tick += 1
      try {
        render()
      } catch (error) {
        debug(`render failed: ${error?.stack ?? error}`)
      }
      schedule()
    }

    const unregisterSlot = context.ui.slot({
      append: "sidebar.content",
      render: (input) => {
        const next = input?.sessionID
        const remount = !live()
        if (remount) mount()
        if (remount || next !== sessionID) {
          sessionID = next
          try {
            render()
          } catch (error) {
            debug(`render failed: ${error?.stack ?? error}`)
          }
          schedule()
        }
        return container
      },
    })

    schedule()
    debug("setup")

    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = undefined
      unregisterSlot?.()
      if (live()) {
        clearBody()
        container.destroy?.()
      }
      debug("cleanup")
    }
  },
}
