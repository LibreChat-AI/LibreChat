/** Why an image was saved unsigned. */
export type UnsignedCode =
  | 'no_identity'
  | 'queue_full'
  | 'queue_timeout'
  | 'timeout'
  | 'worker_stopped'
  | 'sign_failed'
  | 'certificate_refused'
  | 'chain_too_long'
  | 'unsupported_format';
