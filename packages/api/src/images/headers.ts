import type { Response } from 'express';

/** Protect direct navigations to uploaded files, including legacy uploads with active extensions. */
export function setUploadedImageSecurityHeaders(res: Response): void {
  res.append('Content-Security-Policy', 'sandbox');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}
