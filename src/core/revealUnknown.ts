/**
 * A reveal request was sent and Humble's answer was lost or unreadable, so the key may be revealed.
 * Nothing may repeat the request on its own: read the library again to find out.
 */
export class RevealUnknownError extends Error {
  constructor() {
    super('reveal result unknown')
    this.name = 'RevealUnknownError'
  }
}
