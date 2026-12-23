import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { F03StartupCheck } from './f03-startup-check';
import { F03WriteMatrixInterceptor } from './f03-write-matrix.interceptor';

/** F03 kısıtlı profilin uygulama geneli parçaları. Profil kapalıyken ikisi de hiçbir şey yapmaz. */
@Module({ providers: [{ provide: APP_INTERCEPTOR, useClass: F03WriteMatrixInterceptor }, F03StartupCheck] })
export class F03ProfileModule {}
