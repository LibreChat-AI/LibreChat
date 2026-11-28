import type { Document } from 'mongoose';

/** A made sample picture of an AI image model. */
export interface ClipModelSampleRecord {
  modelId: string;
  mime: string;
  base64: string;
}

/**
 * What is known about one image model's sample: the picture when made, else how often making it
 * failed and when it may be tried again (epoch milliseconds). `failureCode` is a short safe code,
 * never provider text.
 */
export interface ClipModelSampleState {
  modelId: string;
  mime?: string;
  base64?: string;
  failures: number;
  retryAt?: number;
  failureCode?: string;
}

export interface IClipModelSample extends Document {
  modelId: string;
  mime?: string;
  base64?: string;
  failures: number;
  retryAt?: Date;
  failureCode?: string;
  createdAt?: Date;
  updatedAt?: Date;
}
