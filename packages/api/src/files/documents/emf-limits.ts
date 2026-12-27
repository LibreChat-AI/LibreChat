/** The converter's JavaScript values. Its pictures are outside the heap: see `emf-guard.ts`. */
export const EMF_HEAP_MB = 128;

/**
 * Memory a conversion may add to that of the idle process. Pictures that fit the default time
 * limit need up to 270 MB, garbage of earlier ones included.
 */
export const EMF_MEMORY_BYTES: number = 384 * 1024 * 1024;
