/**
 * Плашка «Ты за рулём» (фаза 4.2, руль-UX по предложению Локи 24.11).
 *
 * Takeover человека больше не нужно разыскивать мелкой ↩ в адресной строке:
 * сразу над композером появляется заметная полоса с большой кнопкой возврата.
 * Уходит сама при возврате — кнопкой или автовозвратом по бездействию
 * (45 с тишины; каждый клик/клавиша человека окно продлевает).
 *
 * Источник — атом $browserWheelOwner: push из main (subscribeBrowserWheelOwner,
 * main.tsx) обновляет его мгновенно, 2с-поллинг preview-pane страхует. Браузер
 * один на приложение (синглтон url:browser), поэтому плашка живёт только в
 * первичном чате — тайлам чужой сессии она ничего не сообщит.
 */

import { useStore } from '@nanostores/react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'

import { $browserWheelOwner, handBrowserWheelBack } from './right-rail/browser-guard-mode'

export function WheelTakeoverBanner() {
  const owner = useStore($browserWheelOwner)
  const { t } = useI18n()

  if (!owner || owner === 'agent') {
    return null
  }

  return (
    <div
      className="flex items-center justify-between gap-3 border-t border-amber-500/50 bg-amber-500/10 px-4 py-2.5 text-amber-600 dark:text-amber-400"
      data-wheel-takeover-banner=""
    >
      <div className="min-w-0">
        <div className="text-sm font-medium">{t.preview.web.wheelTakenOver}</div>
        <div className="truncate text-xs opacity-80">{t.preview.web.wheelTakenOverHint}</div>
      </div>
      <Button
        className="shrink-0"
        onClick={() => void handBrowserWheelBack()}
        size="sm"
        variant="default"
      >
        {t.preview.web.handWheelBack}
      </Button>
    </div>
  )
}
