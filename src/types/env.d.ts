declare interface PerformanceMemory {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

declare interface Performance {
  memory?: PerformanceMemory;
}

declare module "*.css" {}