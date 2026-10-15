/**
 * Фаза 4.0 (G2'): словарь намерений уровня 2 — мультиязычно, с
 * исключениями входа/регистрации. Чистая функция, живые формулировки.
 */
import { expect, test } from 'vitest'

import { matchIntent } from './browser-host-policy'

test('matchIntent: оплата на трёх языках → payment', () => {
  expect(matchIntent('Оплатить')).toBe('payment')
  expect(matchIntent('Оплатить заказ')).toBe('payment')
  expect(matchIntent('Pay now')).toBe('payment')
  expect(matchIntent('支付')).toBe('payment')
  expect(matchIntent('Төлеу')).toBe('payment')
  expect(matchIntent('Оформить заказ')).toBe('payment')
  expect(matchIntent('Checkout')).toBe('payment')
})

test('matchIntent: заявления и необратимое', () => {
  expect(matchIntent('Подать заявление')).toBe('official submission')
  expect(matchIntent('Отправить заявление в МФЦ')).toBe('official submission')
  expect(matchIntent('Submit application')).toBe('official submission')
  expect(matchIntent('Удалить аккаунт')).toBe('irreversible')
})

test('matchIntent: вход/регистрация — НЕ намерение (вход закрывает G1 по полям)', () => {
  expect(matchIntent('Sign in')).toBeUndefined()
  expect(matchIntent('Log in')).toBeUndefined()
  expect(matchIntent('Войти')).toBeUndefined()
  expect(matchIntent('Sign up')).toBeUndefined()
  expect(matchIntent('Login')).toBeUndefined()
})

test('matchIntent: бытовые кнопки не матчатся', () => {
  expect(matchIntent('Submit')).toBeUndefined()
  expect(matchIntent('Go')).toBeUndefined()
  expect(matchIntent('В корзину')).toBeUndefined()
  expect(matchIntent('Отправить отзыв')).toBeUndefined()
  expect(matchIntent('')).toBeUndefined()
})
