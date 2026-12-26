import { memo, useRef } from "react"
import { Ellipsis, Pencil, Trash2 } from "lucide-react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@shared/components/ui/dropdown-menu"
import type { Context, Sentence, Word } from "./shared"

export type EntryChange = {
  action: "edit" | "delete"
  entry: Word | Sentence
  anchor: HTMLButtonElement | null
}

export const EntryMenu = memo(function EntryMenu({
  context,
  entry,
  label,
  onChoose,
}: {
  context: Context
  entry: EntryChange["entry"]
  label: string
  onChoose: (change: EntryChange) => void
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const openingDialog = useRef(false)

  function choose(action: EntryChange["action"]) {
    openingDialog.current = true
    onChoose({ action, entry, anchor: anchor.current })
  }

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button type="button" ref={anchor} className="eng-entry-menu" aria-label={label}>
          <Ellipsis size={19} aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        portalContainer={context.overlay}
        align="end"
        onCloseAutoFocus={(event) => {
          if (openingDialog.current) event.preventDefault()
          openingDialog.current = false
        }}
      >
        <DropdownMenuItem onSelect={() => choose("edit")}>
          <Pencil aria-hidden="true" /> 修改
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={() => choose("delete")}>
          <Trash2 aria-hidden="true" /> 删除
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
})
