import type { SqlClient } from 'effect/sql/SqlClient'
import type { Fragment } from 'effect/sql/Statement'

// Whether an address (a SQL expression) is an outside address: neither the
// address as it is nor the address without its +tag is a mailbox of this
// deployment as the mailboxes table has them now. hello+x@acme.dev is
// hello@acme.dev, and a mailbox whose own local part has a '+'
// (team+ops@acme.dev) is matched as it is. A domain has no '+', so the first
// '+' is in the local part. Outside addresses keep their tags:
// kim+news@x.com and kim@x.com are two contacts.
export function isOutsideAddress(sql: SqlClient, address: Fragment): Fragment {
  return sql`(
    ${address} NOT IN (SELECT address FROM mailboxes)
    AND (
      CASE WHEN instr(${address}, '+') > 0
        THEN substr(${address}, 1, instr(${address}, '+') - 1)
          || substr(${address}, instr(${address}, '@'))
        ELSE ${address}
      END
    ) NOT IN (SELECT address FROM mailboxes)
  )`
}
