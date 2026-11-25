import { Button, Dialog } from '@couriercrow/ui'

type DiscardDraftDialogProps = {
  onCancel: () => void
  onDiscard: () => void
  open: boolean
}

// The question before a draft with text or attachments is discarded. Cancel
// comes first, so it has the focus.
export function DiscardDraftDialog({
  onCancel,
  onDiscard,
  open
}: DiscardDraftDialogProps) {
  return (
    <Dialog
      description="It will be deleted for everyone with access to this mailbox."
      onClose={onCancel}
      open={open}
      title="Discard this draft?"
    >
      <Button onClick={onCancel} variant="outline">
        Cancel
      </Button>

      <Button onClick={onDiscard}>Discard</Button>
    </Dialog>
  )
}
