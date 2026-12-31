import { BadRequestException, Controller, Get, Param, Query } from '@nestjs/common';
import { PublicInstitutionService } from './public-institution.service';
import { PublicInstitutionCategory } from '@prisma/client';

/// <remarks>Çağrıldığı yerler: PublicInstitutionController.search(), findByCategory(), findByCity().</remarks>
function rowLimit(value: string | undefined, standard: number): number {
  if (value === undefined || value === '') return standard;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new BadRequestException('Kayıt sayısı 1 ile 1000 arasında bir tam sayı olmalıdır.');
  return limit;
}

@Controller('public-institutions')
export class PublicInstitutionController {
  constructor(private readonly service: PublicInstitutionService) {}

  // GET /api/public-institutions/search?q=maliye
  @Get('search')
  async search(@Query('q') query: string, @Query('limit') limit?: string) {
    return this.service.search(query, rowLimit(limit, 20));
  }

  // GET /api/public-institutions/categories
  @Get('categories')
  getCategories() {
    return this.service.getCategories();
  }

  // GET /api/public-institutions/stats
  @Get('stats')
  async getStats() {
    return this.service.getStats();
  }

  // GET /api/public-institutions/by-category/BAKANLIK
  @Get('by-category/:category')
  async findByCategory(
    @Param('category') category: PublicInstitutionCategory,
    @Query('limit') limit?: string,
  ) {
    if (!Object.values(PublicInstitutionCategory).includes(category)) throw new BadRequestException('Kurum türü tanınmıyor.');
    return this.service.findByCategory(category, rowLimit(limit, 100));
  }

  // GET /api/public-institutions/by-city/İstanbul
  @Get('by-city/:city')
  async findByCity(
    @Param('city') city: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.findByCity(city, rowLimit(limit, 100));
  }

  // GET /api/public-institutions/detsis/123456
  @Get('detsis/:detsisNo')
  async findByDetsisNo(@Param('detsisNo') detsisNo: string) {
    return this.service.findByDetsisNo(detsisNo);
  }

  // GET /api/public-institutions/:id
  @Get(':id')
  async findById(@Param('id') id: string) {
    return this.service.findById(id);
  }
}
