import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsInt, IsOptional, IsString, Matches, IsUUID, Length, Min } from 'class-validator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { AssignmentPoolService } from './assignment-pool.service';

class CreatePoolDto {
  @IsString() @Length(1, 120) name!: string;
  @IsArray() @ArrayMaxSize(200) @ArrayUnique() @IsString({ each: true }) @Length(1, 128, { each: true })
  memberUserIds!: string[];
  @IsUUID('4') idempotencyKey!: string;
}

class UpdatePoolDto extends CreatePoolDto {
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) selectionRevision?: string;
  @IsBoolean() isActive!: boolean;
  @IsInt() @Min(1) version!: number;
}

@Controller('assignment-pools')
@UseGuards(JwtAuthGuard, ViewerWriteDenyGuard)
export class AssignmentPoolController {
  constructor(private readonly pools: AssignmentPoolService) {}

  /** Çağıranlar: görev listesi ve havuz ayarları. */
  @Get()
  async list(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actor: string) {
    return { success: true, data: await this.pools.list(tenantId, actor) };
  }

  /** Çağıran: havuz ayarları, yalnız ADMIN. */
  @Get('candidates')
  async candidates(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actor: string) {
    return { success: true, data: await this.pools.candidates(tenantId, actor) };
  }

  /** Çağıranlar: görev ve havuz ekranlarında sonucu belirsiz işlemin geri okunması. */
  @Get('operations/:key')
  async operation(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actor: string,
    @Param('key', new ParseUUIDPipe({ version: '4' })) key: string) {
    return { success: true, data: await this.pools.operation(tenantId, actor, key) };
  }

  /** Çağıran: havuz ayarları, açık üye seçimi. */
  @Post()
  async create(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actor: string, @Body() body: CreatePoolDto) {
    return { success: true, data: await this.pools.save(tenantId, actor, undefined, body) };
  }

  /** Çağıran: havuz ayarları, sıralama ve etkinlik değişimi. */
  @Put(':id')
  async update(@CurrentUser('tenantId') tenantId: string, @CurrentUser('id') actor: string, @Param('id') id: string,
    @Body() body: UpdatePoolDto) {
    return { success: true, data: await this.pools.save(tenantId, actor, id, body) };
  }
}
