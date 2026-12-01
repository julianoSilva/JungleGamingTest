export interface WagerExecutionObserver {
  processing(source: string, outcome: string, seconds: number): void;
}
