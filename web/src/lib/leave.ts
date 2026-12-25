/** Sends the browser to another address, off this app. Its own module so a
 *  test can stand in for it: jsdom does not navigate. */
export function leave(url: string): void {
  window.location.assign(url);
}
