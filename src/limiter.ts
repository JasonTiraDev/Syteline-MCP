/**
 * Slows down repeated failed sign-ins over HTTP, so this server can't be used to guess SyteLine
 * passwords at full speed or to lock out real SyteLine accounts. Counts failures per user name
 * and per client address in a sliding window; once a key reaches its limit, it is refused
 * without asking SyteLine until the window passes. A success clears the user name's count.
 */
export interface SignInLimiterOptions {
  /** Failures per user name before it is blocked. */
  perUser: number;
  /** Failures per client address before it is blocked. */
  perAddress: number;
  windowMs: number;
}

export class SignInLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    readonly options: SignInLimiterOptions = { perUser: 5, perAddress: 20, windowMs: 15 * 60_000 },
    private readonly now: () => number = Date.now
  ) {}

  private recent(key: string): number[] {
    const cutoff = this.now() - this.options.windowMs;
    const list = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) this.failures.set(key, list);
    else this.failures.delete(key);
    return list;
  }

  /** Seconds until this caller may try again, or 0 when the attempt may go ahead. */
  retryAfter(user: string | undefined, address: string): number {
    const checks: Array<[string, number]> = [[`a:${address}`, this.options.perAddress]];
    if (user) checks.push([`u:${user.toLowerCase()}`, this.options.perUser]);
    let wait = 0;
    for (const [key, limit] of checks) {
      const list = this.recent(key);
      if (list.length >= limit) wait = Math.max(wait, Math.ceil((list[list.length - limit] + this.options.windowMs - this.now()) / 1000));
    }
    return wait;
  }

  failed(user: string | undefined, address: string): void {
    const keys = [`a:${address}`, ...(user ? [`u:${user.toLowerCase()}`] : [])];
    for (const key of keys) this.failures.set(key, [...this.recent(key), this.now()]);
    // Keep memory bounded if someone sprays many names.
    if (this.failures.size > 10_000) {
      for (const key of this.failures.keys()) {
        this.recent(key);
        if (this.failures.size <= 5_000) break;
      }
    }
  }

  succeeded(user: string): void {
    this.failures.delete(`u:${user.toLowerCase()}`);
  }
}
