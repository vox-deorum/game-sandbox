// Injected only by the comparison server. Both captures use the same renderer and recording.
export function transform(source, id) {
  if (id.endsWith('/three_branches/renderer/core/presentation.ts')) {
    return insert(
      source,
      'return treatment.scaleByType[type]',
      `if (window.joinery) {
      const scale = { crate: 0.19, lantern: 0.056, bench: 0.125 }[type]
      if (scale) return scale
    }
    return treatment.scaleByType[type]`,
    )
  }
  if (!id.endsWith('/three_branches/renderer/map/bridge-deck-art.ts')) return
  const call = 'drawCrossEdgeShadows(context, plan, treatment, width, height)'
  const layout = insert(
    source,
    'const plan = planBridgeBoards(component, treatment, source)',
    `
      const rails = window.joinery && component.deck.kind === 'axis'
      const style = rails ? { ...treatment, boardsPerCell: 4, sourcePhaseCells: 0.16 } : treatment
      const plan = planBridgeBoards(component, style, source)
      if (rails) lapBoards(plan)
    `,
  )
  return (
    insert(
      layout,
      call,
      `${call}
    if (window.joinery && component.deck.kind === 'axis')
      fitRails(context, plan.bounds.runAxis, treatment.portalMaskInsetCells * BRIDGE_DECK_SOURCE_CELLS)`,
    ) +
    '\n' +
    lapBoards.toString() +
    '\n' +
    fitRails.toString()
  )
}

function insert(source, target, replacement) {
  if (!source.includes(target)) throw Error(`Missing preview insertion point: ${target}`)
  return source.replace(target, replacement)
}

// Overlap the rough edges but keep both landings in place.
function lapBoards(plan) {
  const horizontal = plan.bounds.runAxis === 'horizontal'
  for (const board of plan.boards.slice(1)) {
    board[horizontal ? 'x' : 'y'] -= 1 / 32
    board[horizontal ? 'width' : 'height'] += 1 / 32
  }
}

function fitRails(ctx, axis, inset) {
  ctx.save()
  if (axis === 'vertical') {
    ctx.translate(ctx.canvas.width, 0)
    ctx.rotate(Math.PI / 2)
  }
  const span = (axis === 'vertical' ? ctx.canvas.height : ctx.canvas.width) - 2 * inset
  const across = axis === 'vertical' ? ctx.canvas.width : ctx.canvas.height
  ctx.translate(inset, 0)
  ctx.globalCompositeOperation = 'destination-over'
  ctx.fillStyle = '#31231e'
  ctx.fillRect(8, 4, span - 16, across - 8)
  ctx.globalCompositeOperation = 'source-over'
  const post = Math.min(48, across * 0.22)
  const bays = Math.max(1, Math.round((span - 100) / 214))
  const start = post
  const length = (span - 2 * start) / bays
  for (const edge of [0, 1]) {
    ctx.save()
    if (edge) {
      ctx.translate(span, across)
      ctx.rotate(Math.PI)
    }
    ctx.translate(start, post / 2)
    const shade = ctx.createLinearGradient(0, -post / 2, 0, post)
    shade.addColorStop(0, '#221611aa')
    shade.addColorStop(0.55, '#22161190')
    shade.addColorStop(1, '#22161100')
    ctx.fillStyle = shade
    ctx.fillRect(-post / 2, -post / 2, length * bays + post, post * 1.5)
    for (let i = 0; i < bays; i++) {
      ctx.drawImage(window.joinery, 0, 0, 512, 128, i * length, -19, length, 38)
      ctx.drawImage(window.joinery, 640, 0, 128, 128, (i + 0.5) * length - 21, -21, 42, 42)
    }
    for (let i = 0; i <= bays; i++) {
      ctx.drawImage(window.joinery, 512, 0, 128, 128, i * length - post / 2, -post / 2, post, post)
    }
    ctx.restore()
  }
  ctx.restore()
}
