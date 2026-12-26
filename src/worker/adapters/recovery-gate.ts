/** Failed schema remains disabled until the config or observed file signature changes. */
export class RecoveryGate {
  private rejected: string | null = null;
  allows(signature: string): boolean { return this.rejected !== signature; }
  /** Returns true when this signature is newly rejected (not a repeat of the active latch). */
  reject(signature: string): boolean {
    const isNew = this.rejected !== signature;
    this.rejected = signature;
    return isNew;
  }
  accept(): void { this.rejected = null; }
}
