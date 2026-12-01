import { Controller, Get, Inject, Module, Res, ServiceUnavailableException } from '@nestjs/common';
import { loadEnvironment } from '../../config/environment';
import { MetricsExporter } from '../infrastructure/observability/metrics-exporter';

@Controller()
class MetricsController {
  constructor(@Inject(MetricsExporter) private readonly exporter: MetricsExporter) {}
  @Get('metrics')
  async get(@Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown }) {
    try {
      const text = await this.exporter.scrape(); response.setHeader('Content-Type', this.exporter.contentType); return text;
    } catch { throw new ServiceUnavailableException({ statusCode: 503, code: 'STORAGE_UNAVAILABLE', message: 'Metrics are temporarily unavailable' }); }
  }
}
@Module({ controllers: [MetricsController], providers: [{ provide: MetricsExporter,
  useFactory: () => new MetricsExporter(loadEnvironment().databaseUrl) }] })
export class MetricsModule {}
