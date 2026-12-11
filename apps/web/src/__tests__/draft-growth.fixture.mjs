import assert from 'node:assert/strict'

// Measure in layout pixels, before the narrow-screen editor's visual scale.
export async function assertDraftLines(input) {
  await input.fill('')
  const { height, frame, line, padding, charsPerLine } = await input.evaluate(el => {
    const style = getComputedStyle(el)
    const canvas = document.createElement('canvas').getContext('2d')
    canvas.font = `${style.fontSize} ${style.fontFamily}`
    const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    return {
      charsPerLine: width / canvas.measureText('W').width,
      height: el.offsetHeight, frame: el.closest('[data-conversation-input]').offsetHeight,
      line: parseFloat(style.lineHeight), padding: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
    }
  })
  assert.ok(Math.abs(height - line - padding) <= 1, 'empty editor should fit one line')
  assert.ok(await input.evaluate(el => el.getBoundingClientRect().height >= 40),
    'the first line should have a comfortable visible input area')
  for (const [count, value] of [
    [1, 'Short'], [2, 'First\nSecond'], [3, 'W'.repeat(Math.round(charsPerLine * 2.5))],
    [2, 'W'.repeat(Math.round(charsPerLine * 1.5))], [1, 'Short'],
  ]) {
    await input.fill(value)
    const extra = (count - 1) * line
    assert.ok(Math.abs(await input.evaluate(el => el.offsetHeight) - height - extra) <= 1)
    assert.ok(Math.abs(await input.evaluate(el => el.closest('[data-conversation-input]').offsetHeight) - frame - extra) <= 1)
  }
  return height
}

// Fixed sizing reproduces the layout of a textarea in engines that ignore field-sizing.
export async function assertDraftGrowth(page, input) {
  for (const sizing of ['native', 'fixed']) {
    const override = sizing === 'fixed' ? await page.addStyleTag({ content: 'textarea { field-sizing: fixed !important }' }) : null
    try {
      const short = await assertDraftLines(input)
      await input.fill('Review the source references. '.repeat(180))
      const metrics = await input.evaluate(el => ({
        sizing: getComputedStyle(el).getPropertyValue('field-sizing'),
        height: el.offsetHeight, scroll: el.scrollHeight, cap: Math.min(innerHeight * 0.3, visualViewport.height * 0.3, 10 * parseFloat(getComputedStyle(document.documentElement).fontSize)),
      }))
      if (sizing === 'native' && await page.evaluate(() => CSS.supports('field-sizing', 'content'))) assert.equal(metrics.sizing, 'content')
      if (sizing === 'fixed') assert.notEqual(metrics.sizing, 'content')
      assert.ok(metrics.height > short * 2 && Math.abs(metrics.height - metrics.cap) <= 1 && metrics.scroll > metrics.height,
        `${sizing} draft must grow up to its cap and scroll: ${JSON.stringify(metrics)}`)
      await input.fill('Short again')
      assert.ok(Math.abs(await input.evaluate(el => el.offsetHeight) - short) < 1)
    } finally {
      await override?.evaluate(el => el.remove())
    }
  }
}

export async function shrinkVisualViewport(page) {
  const layout = await page.evaluate(() => [innerHeight, document.documentElement.clientHeight])
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 460 })
    visualViewport.dispatchEvent(new Event('resize'))
  })
  assert.deepEqual(await page.evaluate(() => [innerHeight, document.documentElement.clientHeight]), layout)
}

export async function assertComposerActionsReachable(page) {
  for (const name of ['Attach image', 'Send']) {
    const button = page.getByRole('button', { name, exact: true })
    // Session acceptance can briefly disable controls. Check their resting hit targets
    // before Playwright clicks, which could otherwise scroll a hidden button into view.
    await page.waitForFunction(el => {
      const r = el.getBoundingClientRect()
      const top = visualViewport.offsetTop
      return !el.disabled && r.top >= top && r.bottom <= top + visualViewport.height
        && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
    }, await button.elementHandle(), { timeout: 8000 })
  }
}
