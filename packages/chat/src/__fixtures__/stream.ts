/** The event stream a started turn is read from, in place of the page's `XMLHttpRequest`, which
 *  the test writes frames to. */
export class Stream extends EventTarget {
  static HEADERS_RECEIVED = 2;
  static opened: Stream[] = [];
  status = 200;
  readyState = 0;
  response = '';
  responseText = '';
  open(): void {
    Stream.opened.push(this);
  }
  setRequestHeader(): void {}
  send(): void {}
  abort(): void {}
  getAllResponseHeaders(): string {
    return 'content-type: text/event-stream\r\n';
  }
  write(...frames: object[]): void {
    this.emit('message', frames);
  }
  /** Attachments as events of their own name, which is the other form the stream may carry. */
  attach(...attachments: object[]): void {
    this.emit('attachment', attachments);
  }
  /** The server ends the turn with an error. */
  fail(data: object): void {
    this.emit('error', [data]);
  }
  private emit(event: string, frames: object[]): void {
    if (this.readyState < Stream.HEADERS_RECEIVED) {
      this.readyState = Stream.HEADERS_RECEIVED;
      this.dispatchEvent(new Event('readystatechange'));
    }
    for (const frame of frames) {
      this.responseText += `event: ${event}\ndata: ${JSON.stringify(frame)}\n\n`;
    }
    this.response = this.responseText;
    this.dispatchEvent(new Event('progress'));
  }
}
