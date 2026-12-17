// Nick patterns from chat settings. An entry is a plain nick, or a glob where *
// stands for any run of characters and ? for exactly one. A pattern has to cover
// the whole nick, and case doesn't count.

// Nicks can hold [ ] { } | ^ and \, which all mean something in a regex.
const REGEX_SPECIALS = /[.+^${}()|[\]\\]/g

function patternToRegExp(pattern: string): RegExp {
  const source = pattern
    .replace(REGEX_SPECIALS, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')

  return new RegExp(`^${source}$`, 'i')
}

/** A test for whether a nick matches any of `patterns`. */
export function nickMatcher(patterns: string[]): (nick: string) => boolean {
  const compiled = patterns
    .map(pattern => pattern.trim())
    .filter(Boolean)
    .map(patternToRegExp)

  return nick => compiled.some(re => re.test(nick))
}
