import { Module } from '@nestjs/common';
import { ApplePurchaseController } from './apple-purchase.controller';
import { ApplePurchaseService } from './apple-purchase.service';
import { APPLE_HISTORY, appleHistoryFromEnv } from './apple-history';
import { APPLE_VERIFIER, LibraryAppleVerifier } from './apple-verifier';

@Module({
  controllers: [ApplePurchaseController],
  providers: [
    ApplePurchaseService,
    { provide: APPLE_VERIFIER, useFactory: () => new LibraryAppleVerifier() },
    { provide: APPLE_HISTORY, useFactory: () => appleHistoryFromEnv() },
  ],
})
export class ApplePurchaseModule {}
