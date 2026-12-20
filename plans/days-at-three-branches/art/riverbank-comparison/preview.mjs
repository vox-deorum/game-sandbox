// Run from the repository root. The Vite transform affects only this preview server.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const bridge = process.argv.includes('--bridge')
const args = process.argv.slice(2).filter((arg) => arg !== '--bridge')
const output = args[1] ?? (bridge ? 'tmp/bridge' : 'tmp/riverbank')
await mkdir(output, { recursive: true })
const recording = args[0] ?? 'frontend/test/fixtures/three-branches-recording.jsonl'
const [header, state] = (await readFile(recording, 'utf8')).split('\n').slice(0, 2).map(JSON.parse)
const svg = await readFile(
  new URL(bridge ? '../bridge-comparison/joinery.svg' : 'riverbank.svg', import.meta.url),
  'base64',
)
const bridgePreview = bridge ? await import('../bridge-comparison/study.mjs') : null
const server = await createServer({
  root: 'frontend',
  optimizeDeps: { entries: ['../environments/three_branches/renderer/index.ts'] },
  server: { host: '127.0.0.1', port: 5189, hmr: false },
  plugins: [
    {
      name: 'riverbank-study',
      enforce: 'pre',
      configureServer(server) {
        server.middlewares.use('/study.html', (_request, response) => {
          response.setHeader('Content-Type', 'text/html')
          response.end('<body style="margin:0"><div style="height:100vh"></div></body>')
        })
      },
      transform(source, id) {
        if (bridgePreview) return bridgePreview.transform(source, id)
        if (!id.endsWith('/three_branches/renderer/map/map-layer.ts')) return
        const call = 'reedMarksGraphics(art.contours, art.routes.visualRows, names, cellSize)'
        if (!source.includes(call)) throw Error('Check the reed layer insertion point')
        return (
          source.replace(
            call,
            `window.bankStudy ? study(art.contours, art.routes.visualRows, cellSize) : ${call}`,
          ) +
          "\nimport { Texture } from 'pixi.js'\n" +
          study.toString()
        )
      },
    },
  ],
})
await server.listen()
const browser = await chromium.launch({
  args: ['--enable-unsafe-swiftshader', `--log-file=${resolve(output, 'browser.log')}`],
})
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } })
  page.on('pageerror', console.error)
  page.on('console', (msg) => {
    if (msg.text().startsWith('Three Branches')) console.error(msg.text())
  })
  for (const variant of ['study', 'current']) {
    await page.goto(`${server.resolvedUrls.local[0]}study.html`)
    const renderer = `/@fs/${resolve('environments/three_branches/renderer/index.ts').replaceAll('\\', '/')}`
    await page.evaluate(
      async ({ variant, header, state, renderer, svg, bridge }) => {
        if (variant === 'study') {
          const sheet = new Image()
          sheet.src = `data:image/svg+xml;base64,${svg}`
          await sheet.decode()
          if (bridge) window.joinery = sheet
          else
            window.bankStudy = Array.from({ length: sheet.width / 256 }, (_, i) => {
              const canvas = document.createElement('canvas')
              canvas.width = canvas.height = 256
              canvas.getContext('2d').drawImage(sheet, i * 256, 0, 256, 256, 0, 0, 256, 256)
              return canvas
            })
        }
        const { ThreeBranchesRenderer } = await import(renderer)
        const view = ThreeBranchesRenderer.mount({
          container: document.querySelector('div'),
          header,
          controlledPlayers: [],
        })
        window.show = async (tick, phase) => {
          Object.assign(state.overlay, { tick, phase })
          state.tick = tick
          await view.render(state)
        }
        await window.show(600, 'midday')
      },
      { variant, header, state, renderer, svg, bridge },
    )
    await page.waitForSelector('[data-three-branches-assets=ready]', { timeout: 45000 })
    if (variant === 'study') {
      const sheet = await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        if (window.joinery) {
          canvas.width = window.joinery.width
          canvas.height = window.joinery.height
          canvas.getContext('2d').drawImage(window.joinery, 0, 0)
          return canvas.toDataURL().split(',')[1]
        }
        canvas.width = window.bankStudy.length * 256
        canvas.height = 256
        for (const [i, frame] of window.bankStudy.entries()) {
          canvas.getContext('2d').drawImage(frame, i * 256, 0)
        }
        return canvas.toDataURL().split(',')[1]
      })
      await writeFile(
        `${output}/${bridge ? 'joinery' : 'riverbank'}.png`,
        Buffer.from(sheet, 'base64'),
      )
    }
    for (const [name, delta] of [
      ['wide', 1800],
      ['town', -700],
      ['detail', -900],
      ['dark', 900],
    ]) {
      if (name === 'dark') await page.evaluate(() => window.show(1080, 'night'))
      await page.mouse.move(600, 520)
      await page.mouse.wheel(0, delta)
      await page.waitForTimeout(550)
      await page.screenshot({ path: `${output}/${variant}-${name}.png` })
    }
  }
} finally {
  await browser.close()
  await server.close()
}

// This function runs inside the renderer module with the same route mask as the live reeds.
function study(plan, rows, cell) {
  const marks = new Graphics()
  const frames = window.bankStudy.map((canvas) => {
    const texture = Texture.from(canvas)
    texture.source.autoGenerateMipmaps = true
    return texture
  })
  const reeds = materialSurface(plan, 'reeds')
  const unit = (...key) => hashUnit(stableHashParts('marsh', ...key))
  function stamp(frame, x, y, size, angle, alpha) {
    const radius = size / 2
    if (x < radius || y < radius || x > rows[0].length - radius || y > rows.length - radius) return
    marks.context
      .save()
      .rotate(angle)
      .translate(x * cell, y * cell)
      .setFillStyle({ alpha })
      .texture(frames[frame], 0xffffff, -radius * cell, -radius * cell, size * cell, size * cell)
      .restore()
  }
  for (let y = 0; y < rows.length; y++)
    for (let x = 0; x < rows[y].length; x++) {
      const u = x + unit(x, y, 'u'),
        v = y + unit(x, y, 'v')
      const angle = unit(x, y, 'direction') * 6.28
      if (reeds(u, v)) {
        stamp(6, u, v, 1.2 + unit(x, y, 'wash'), angle, 0.48)
        stamp(7, u, v, 1.23, angle, 0.52)
      }
    }
  for (const chain of plan.chains) {
    const shore = chain.shorelineSpans.length > 0
    if (!shore && !chain.materials.includes('reeds')) continue
    let next = 0
    for (const point of chain.points) {
      if (point.rawOffset < next) continue
      const roll = (key) => unit(chain.id, point.rawOffset, key)
      next = point.rawOffset + 0.14 + roll('gap') ** 3 * 1.15
      const angle = roll('angle') * 6.28
      stamp(6, point.x, point.y, 0.58 + roll('wash'), angle, shore ? 0.28 : 0.21)
      if (!shore) {
        stamp(7, point.x, point.y, 0.65 + roll('size'), angle, 0.44)
        continue
      }
      stamp(
        roll('stone') > 0.72 ? 4 : 3,
        point.x + 0.12 * Math.cos(angle),
        point.y + 0.12 * Math.sin(angle),
        0.27 + 0.48 * roll('size'),
        angle,
        0.76,
      )
    }
  }
  for (let y = 0; y < rows.length; y++)
    for (let x = 0; x < rows[y].length; x++) {
      for (let i = 0; i < 4; i++) {
        const roll = (key) => unit(x, y, i, key)
        const u = x + roll('x'),
          v = y + roll('y')
        if (!reeds(u, v)) continue
        const type = roll('type')
        const frame = type < 0.29 ? 0 : type < 0.66 ? 1 : type < 0.8 ? 2 : 5
        stamp(
          frame,
          u,
          v,
          0.34 + 0.61 * roll('size'),
          (roll('turn') - 0.5) * (frame === 0 ? 1.6 : 6.28),
          0.78,
        )
      }
    }
  return marks
}
