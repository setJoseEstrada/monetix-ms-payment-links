import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { loadConfig } from './shared/config/config';
import { configureHttp } from './shared/http/bootstrap';

async function bootstrap() {
  const app = configureHttp(await NestFactory.create(AppModule, { bufferLogs: true }));
  const config = loadConfig();
  await app.listen(config.port, config.host);
}
void bootstrap();
