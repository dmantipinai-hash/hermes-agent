/**
 * @vitest-environment jsdom
 *
 * Unit tests for the clickable-node census (рывок 5.2, часть 2 (А)) — the
 * page-side function that finds clickable elements without a role. Cursor
 * comes injected: jsdom does not compute styles, the live page does.
 */

import { expect, test } from 'vitest'

import { clickableCensus } from './browser-host-snapshot'

const page = (html: string): Document => {
  document.body.innerHTML = html

  return document
}

/** Курсор — из inline-стиля (как его видит ценз на живой странице). */
const cursorOf = (element: Element): string => (element as HTMLElement).style.cursor

/** Позиция элемента в document.querySelectorAll('*') — так её считает ценз. */
const positionOf = (doc: Document, selector: string): number => Array.from(doc.querySelectorAll('*')).indexOf(doc.querySelector(selector) as Element)

test('census: верхний элемент с курсом-рукой без интерактивных потомков — кандидат с подписью', () => {
  const doc = page(
    '<header>' +
      '<div id="line" style="cursor: pointer"><div style="cursor: pointer"><span>Москва, ул. Ленина</span></div></div>' +
      '<a href="/cart" style="cursor: pointer">Корзина</a>' +
      '</header>'
  )
  const out = clickableCensus(doc, cursorOf)

  // прод-ценз идёт по ВСЕМУ документу (html/head/body в счёте) — тот же порядок, что даст DOM.querySelectorAll от корня
  expect(out.total).toBe(doc.querySelectorAll('*').length)
  expect(out.cands).toEqual([{ d: positionOf(doc, '#line'), tag: 'DIV', label: 'Москва, ул. Ленина' }])
})

test('census: наследники руки родителя, ссылки и кнопки, обёртки с интерактивным потомком — не кандидаты', () => {
  const doc = page(
    '<div id="card" style="cursor: pointer"><div style="cursor: pointer"><button>В корзину</button></div></div>' +
      '<a href="/x" style="cursor: pointer"><span style="cursor: pointer">Внутри ссылки</span></a>' +
      '<button style="cursor: pointer">Сам кнопка</button>' +
      '<div role="option" style="cursor: pointer">Роль без тега</div>' +
      '<span style="cursor: default">Просто текст</span>'
  )
  const out = clickableCensus(doc, cursorOf)

  expect(out.cands).toEqual([])
})

test('census: имя — aria-label, затем title, затем текст; безымянный узел пропускается', () => {
  const doc = page(
    '<div id="a" aria-label="Закрыть окно" style="cursor: pointer"><svg></svg></div>' +
      '<div id="b" title="Подсказка" style="cursor: pointer"></div>' +
      '<div id="c" style="cursor: pointer"><img alt="Логотип" src="x.png"></div>' +
      '<div id="d" style="cursor: pointer"><svg></svg></div>' +
      '<div id="e" style="cursor: pointer">  Текст   с   пробелами  </div>'
  )
  const out = clickableCensus(doc, cursorOf)

  expect(out.cands.map(c => c.label)).toEqual(['Закрыть окно', 'Подсказка', 'Логотип', 'Текст с пробелами'])
  expect(out.cands.map(c => c.d)).toEqual(['#a', '#b', '#c', '#e'].map(id => positionOf(doc, id)))
})

test('census: индекс — позиция в document.querySelectorAll("*"), тег — верхний регистр', () => {
  const doc = page('<main><b>жирный</b><section id="s" style="cursor: pointer"><i>курсив</i></section><a href="#x">ссылка</a></main>')
  const out = clickableCensus(doc, cursorOf)

  expect(out.total).toBe(doc.querySelectorAll('*').length)
  expect(out.cands).toEqual([{ d: positionOf(doc, '#s'), tag: 'SECTION', label: 'курсив' }])
})

test('census: функция самодостаточна — её текст исполняется в странице без модуля', () => {
  // Паттерн actInPage: в страницу уходит .toString(). Всё нужное — внутри:
  // ветка без cursorOf читает вычисленный стиль сама (jsdom считает inline-стиль).
  const inPage = new Function(`return (${clickableCensus.toString()})`)() as (root: Document | Element) => { total: number; cands: unknown[] }

  document.body.innerHTML = '<div style="cursor: pointer">Адрес</div>'

  expect(inPage(document)).toEqual({ total: document.querySelectorAll('*').length, cands: [{ d: positionOf(document, 'div'), tag: 'DIV', label: 'Адрес' }] })
})
