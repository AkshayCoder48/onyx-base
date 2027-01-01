'use client'

/** AddAccountDialog — sign in to another Telegram account; sessions switch instantly. */
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { TelegramLogin } from '@/components/telegram-login'

export function AddAccountDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-zinc-800 bg-[#101013] sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="text-zinc-100">Add account</DialogTitle>
          <DialogDescription className="text-zinc-500">Each Telegram account has its own isolated database.</DialogDescription>
        </DialogHeader>
        {open && <TelegramLogin onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  )
}
