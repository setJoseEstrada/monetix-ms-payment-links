import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Kafka, Producer } from 'kafkajs';
import { KAFKA } from '../../../shared/infrastructure/tokens';
import { EventPublisher, OutgoingMessage } from '../../application/ports';

/**
 * Productor idempotente (enable.idempotence): si kafkajs reintenta un envío por red,
 * el broker no lo duplica. Aun así la entrega es "al menos una vez" (el relay puede
 * caerse después de enviar y antes de marcar publicado), por eso el consumidor deduplica.
 */
@Injectable()
export class KafkaEventPublisher implements EventPublisher, OnModuleDestroy {
  private producer: Producer | null = null;

  constructor(@Inject(KAFKA) private readonly kafka: Kafka) {}

  private async ready(): Promise<Producer> {
    if (!this.producer) {
      const p = this.kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
      await p.connect();
      this.producer = p;
    }
    return this.producer;
  }

  async publish(messages: OutgoingMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const producer = await this.ready();
    const byTopic = new Map<string, OutgoingMessage[]>();
    for (const m of messages) byTopic.set(m.topic, [...(byTopic.get(m.topic) ?? []), m]);
    await producer.sendBatch({
      acks: -1, // todas las réplicas en sincronía confirman
      topicMessages: [...byTopic.entries()].map(([topic, ms]) => ({
        topic,
        messages: ms.map((m) => ({ key: m.key, value: m.value, headers: m.headers })),
      })),
    });
  }

  async onModuleDestroy() {
    await this.producer?.disconnect();
  }
}
