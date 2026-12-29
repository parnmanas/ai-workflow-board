import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { SharedServicesModule } from '../../services/shared-services.module';
import { MemoFilesService } from './memo-files.service';
import { MemoLockService } from './memo-lock.service';
import { MemoController, MemoMediaController } from './memo.controller';
import { MemoService } from './memo.service';

/** Memos (docs/memos.md). MemoMediaController comes first: its fixed paths must not be read as a memo's id. */
@Module({
  imports: [SharedServicesModule],
  controllers: [MemoMediaController, MemoController],
  providers: [AuthGuard, MemoService, MemoFilesService, MemoLockService],
})
export class MemoModule {}
