import * as React from 'react'
import Link from 'next/link'
import { MessageSquarePlus } from 'lucide-react'
import { Button } from '@/lib/ui'

/** The new chat page creates the row on the first message, so a tap writes nothing (#251). */
const NEW_CHAT_PATH = '/chat/new'

export function NewConversationButton(): React.JSX.Element {
  return (
    <Button asChild>
      <Link href={NEW_CHAT_PATH}>
        <MessageSquarePlus className="mr-1 h-4 w-4" aria-hidden />
        New conversation
      </Link>
    </Button>
  )
}
