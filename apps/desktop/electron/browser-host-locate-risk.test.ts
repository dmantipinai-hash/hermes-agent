// @vitest-environment jsdom
/**
 * Фаза 4.1: risk-проба locateScript на «цели-хосте» (press без ref →
 * activeElement/body). Текст body — это текст ВСЕЙ страницы: словарь
 * намерений на нём рождал бы ложный handoff («где-то на странице есть
 * слово оплатить»). Хост-элемент risk-меток не несёт; настоящая кнопка —
 * несёт, как раньше.
 */
import { expect, test } from 'vitest'

import { locateScript } from './browser-host-input'

// locateScript — IIFE-выражение; в jsdom исполняется как есть.
// eslint-disable-next-line no-eval
const runLocate = (action: Parameters<typeof locateScript>[0]) => JSON.parse(String(eval(locateScript(action))))

test('фаза 4.1: press без цели — risk без label/userOnly (текст страницы не матчится)', () => {
  document.body.innerHTML = '<main>Оплатить заказ немедленно Pay now</main>'

  const out = runLocate({ key: 'Enter', kind: 'press' })

  // подсущество locate с «без цели» пало на activeElement/body — успех
  expect(out.success).toBe(true)
  expect(out.risk).toEqual({ level: 1 })
})

test('контроль: настоящая кнопка несёт label для словаря намерений', () => {
  document.body.innerHTML = '<button id="pay">Оплатить</button>'

  const out = runLocate({ kind: 'click', selector: '#pay' })

  expect(out.success).toBe(true)
  expect(out.risk.label).toBe('Оплатить')
  expect(out.risk.level).toBe(1)
})
