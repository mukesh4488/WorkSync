import { Module } from '@nestjs/common';
import { AiConfig } from './ai-config';
import { AiController } from './ai.controller';
import { AiFactsService } from './ai-facts.service';
import { AI_PROVIDER } from './ai-provider';
import { AiService } from './ai.service';
import { AnthropicProvider } from './anthropic.provider';

@Module({
  controllers: [AiController],
  providers: [
    AiConfig,
    AiFactsService,
    AiService,
    {
      // The one place a vendor is chosen. No key = null = "not configured" everywhere.
      provide: AI_PROVIDER,
      inject: [AiConfig],
      useFactory: (config: AiConfig) =>
        config.apiKey
          ? new AnthropicProvider({
              apiKey: config.apiKey,
              apiUrl: config.apiUrl,
              model: config.model,
            })
          : null,
    },
  ],
})
export class AiModule {}
