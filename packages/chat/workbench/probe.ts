/** Filled in with the measure command; the page only reports where a run is. */
export const probe = {
  onReady(): void {
    document.documentElement.dataset.bench = 'ready';
  },
  onRun(running: boolean): void {
    document.documentElement.dataset.run = running ? 'running' : 'done';
  },
};
