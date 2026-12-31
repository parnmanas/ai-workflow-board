import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { TagsController } from './tags.controller';

@Module({ controllers: [TagsController], providers: [AuthGuard] })
export class TagsModule {}
