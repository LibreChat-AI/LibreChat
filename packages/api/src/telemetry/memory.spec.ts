import { metrics } from '@opentelemetry/api';
import type { Meter, ObservableCallback } from '@opentelemetry/api';
import {
  recordChildBacklog,
  startMemoryTelemetry,
  stopMemoryTelemetry,
  recordPayload,
} from './memory';

it('records only numeric sizes and timings and unregisters process observations', () => {
  const payload = jest.fn();
  const latency = jest.fn();
  const backlog = jest.fn();
  const frames = jest.fn();
  const addCallback = jest.fn();
  const removeCallback = jest.fn();
  const meter = {
    createHistogram: jest
      .fn()
      .mockReturnValueOnce({ record: payload })
      .mockReturnValueOnce({ record: latency })
      .mockReturnValueOnce({ record: backlog })
      .mockReturnValueOnce({ record: frames }),
    createObservableGauge: jest.fn().mockReturnValue({ addCallback, removeCallback }),
  };
  const getMeter = jest.spyOn(metrics, 'getMeter').mockReturnValue(meter as unknown as Meter);
  recordPayload('workspace_response', 1, 1);
  expect(getMeter).not.toHaveBeenCalled();
  startMemoryTelemetry();
  try {
    startMemoryTelemetry();
    expect(getMeter).toHaveBeenCalledTimes(1);
    recordPayload('workspace_response', 123, 4);
    recordChildBacklog(65536, 5, 'growth');
    expect(payload).toHaveBeenCalledWith(123, { stage: 'workspace_response' });
    expect(latency).toHaveBeenCalledWith(4, { stage: 'workspace_response' });
    expect(backlog).toHaveBeenCalledWith(65536, { phase: 'growth' });
    expect(frames).toHaveBeenCalledWith(5, { phase: 'growth' });
    const callback: ObservableCallback = addCallback.mock.calls[0][0];
    const observe = jest.fn();
    callback({ observe });
    expect(observe.mock.calls.map(([, tags]) => tags.kind)).toEqual([
      'rss',
      'heap_used',
      'heap_total',
      'external',
      'array_buffers',
    ]);
  } finally {
    stopMemoryTelemetry();
  }
  expect(removeCallback).toHaveBeenCalledWith(addCallback.mock.calls[0][0]);
  recordPayload('workspace_response', 1, 1);
  expect(payload).toHaveBeenCalledTimes(1);
});
