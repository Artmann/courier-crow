// Finds the product's old name, Mailbox, where it must not appear any more:
// package names, the command, environment variables, the local folder,
// Cloudflare resource names and the product in user-facing text. The word
// "mailbox" for an address people read mail in is the domain word and
// stays, so every rule matches only how the product was named.

export interface OldNameRule {
  // Lines that match this are the domain word, not the product.
  allow?: RegExp
  name: string
  pattern: RegExp
}

export interface OldNameFinding {
  file: string
  line: number
  rule: string
  text: string
}

export const oldNameRules: ReadonlyArray<OldNameRule> = [
  { name: 'old package name', pattern: /@mailbox\// },
  {
    name: 'old command',
    pattern:
      /\bmailbox (?:credentials|deploy|doctor|init|plan|purge|rotate-app-secret|set-secret)\b|bunx mailbox\b|`mailbox`/
  },
  { name: 'old environment variable', pattern: /\bMAILBOX_[A-Z]/ },
  { name: 'old local folder', pattern: /(?:^|[^\w.]|\\n)\.mailbox\b/ },
  {
    // wroteFirst is 'contact' or 'mailbox', "mailbox" in quotes in the
    // designs, and the --mailbox flag of crow init (its name in
    // initFlagNames and its question): the domain word.
    allow: /wroteFirst|'contact'|domain word|"mailbox" stays|\binitFlagNames = \[|^\s*flag: 'mailbox',$/,
    name: 'old resource name',
    pattern:
      /(['"])mailbox\1|\b(?:bucket|database|Worker|workerExists|findBucket|findDatabase|createBucket|createDatabase) mailbox\b|\/(?:buckets|scripts)\/mailbox\b/i
  },
  {
    name: 'old product name',
    pattern: new RegExp(
      [
        // The product as a title-case name.
        String.raw`\bMailbox(?:'s)? (?:answered|app|apps|at https|catch-all|cannot|CLI|deploy|deployment|did not|does not|handles|has never|helps|is a shared|is built|keeps|knows|left|made|needs|people|records|sends|supports|unsubscribe)\b`,
        String.raw`\b(?:before|from|in|reach|to|with) Mailbox\b(?! (?:name|hello)\b)`,
        String.raw`\bMailbox's\b`,
        String.raw`['">]Mailbox['"<]`,
        String.raw`\(\d+\) Mailbox\b`,
        String.raw`^#+ Mailbox\s*$`,
        String.raw`^#+ .*\bMailbox$`,
        String.raw`^\s*Mailbox\s*$`,
        // The product written in lower case.
        String.raw`\bmailbox (?:app|CLI|command|repository)\b`,
        String.raw`\b(?:bug|fix) in mailbox\b`,
        String.raw`\b(?:inside|running) mailbox\b`
      ].join('|')
    )
  }
]

export function findOldNames(
  file: string,
  content: string
): ReadonlyArray<OldNameFinding> {
  const findings: OldNameFinding[] = []
  const lines = content.split('\n')

  lines.forEach((text, index) => {
    for (const rule of oldNameRules) {
      if (!rule.pattern.test(text)) {
        continue
      }

      if (rule.allow?.test(text) === true) {
        continue
      }

      findings.push({ file, line: index + 1, rule: rule.name, text: text.trim() })
    }
  })

  return findings
}
