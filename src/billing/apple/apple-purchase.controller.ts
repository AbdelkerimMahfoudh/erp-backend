import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ClsService } from 'nestjs-cls';
import { ArrayMaxSize, IsArray, IsIn, IsString, IsUUID, Length, MaxLength, ValidateIf } from 'class-validator';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermissions } from '../../rbac/require-permissions.decorator';
import { ApplePurchaseService } from './apple-purchase.service';

export class AppleIntentDto {
  @IsString() @Length(10, 100) productId!: string;
  @IsIn(['store', 'store_request']) targetKind!: 'store' | 'store_request';
  @ValidateIf((o: AppleIntentDto) => o.targetKind === 'store') @IsUUID() branchId?: string;
  @ValidateIf((o: AppleIntentDto) => o.targetKind === 'store_request') @IsUUID() requestId?: string;
}

export class AppleTransactionDto {
  @IsString() @MaxLength(20_000) signedTransaction!: string;
}

export class AppleRestoreDto {
  @IsArray() @ArrayMaxSize(100) @IsString({ each: true }) @MaxLength(20_000, { each: true }) signedTransactions!: string[];
}

export class AppleNotificationDto {
  @IsString() @MaxLength(60_000) signedPayload!: string;
}

/**
 * Apple In-App Purchase (docs/123). The app buys only through Apple's sheet; the server grants only what Apple signed.
 * Buying is an Owner's act, like paying on the website (`settings.manage`).
 */
@ApiTags('billing')
@Controller({ path: 'billing/apple', version: '1' })
export class ApplePurchaseController {
  constructor(
    private readonly apple: ApplePurchaseService,
    private readonly cls: ClsService,
  ) {}

  @Post('intents')
  @ApiBearerAuth()
  @RequirePermissions('settings.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Reserve a purchase: returns the appAccountToken to pass to StoreKit' })
  intent(@Body() dto: AppleIntentDto) {
    const target = dto.targetKind === 'store' ? { kind: 'store' as const, branchId: dto.branchId! } : { kind: 'store_request' as const, requestId: dto.requestId! };
    return this.apple.createIntent(this.cls.get<Buffer>('companyId'), this.cls.get<string>('userId'), dto.productId, target);
  }

  @Post('transactions')
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePermissions('settings.manage')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @ApiOperation({ summary: 'Deliver a signed transaction (purchase, unfinished or restored); grants once' })
  transaction(@Body() dto: AppleTransactionDto) {
    return this.apple.submitSignedTransaction(this.cls.get<Buffer>('companyId'), dto.signedTransaction);
  }

  @Post('restore')
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePermissions('settings.manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Restore: the device’s signed transactions, then Apple’s own history when configured' })
  async restore(@Body() dto: AppleRestoreDto) {
    const companyId = this.cls.get<Buffer>('companyId');
    const fromDevice = await this.apple.restore(companyId, dto.signedTransactions);
    const hasRecord = fromDevice.purchases.length > 0;
    const fromApple = hasRecord ? await this.apple.restoreFromApple(companyId) : null;
    return { device: fromDevice.results, apple: fromApple ? { available: fromApple.available, results: fromApple.results } : null, purchases: fromApple?.purchases ?? fromDevice.purchases };
  }

  @Get('transactions')
  @ApiBearerAuth()
  @RequirePermissions('settings.manage')
  @ApiOperation({ summary: 'This business’s Apple purchases' })
  list() {
    return this.apple.listForCompany(this.cls.get<Buffer>('companyId'));
  }

  /** App Store Server Notifications V2. Public: authenticity is Apple's signature, checked before anything is read. */
  @Post('notifications')
  @Public()
  @HttpCode(200)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  notification(@Body() dto: AppleNotificationDto) {
    return this.apple.handleNotification(dto.signedPayload);
  }
}
