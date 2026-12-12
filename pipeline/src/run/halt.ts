let reason: string | undefined;

/** Make every later database statement in this process fail before it is sent. */
export function haltDatabase(why: string): void {
  reason ??= why;
}

export function assertNotHalted(): void {
  if (reason !== undefined) throw new Error(`database access halted: ${reason}`);
}

export function resetHalt(): void {
  reason = undefined;
}
