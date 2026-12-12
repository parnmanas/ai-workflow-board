import { Body, Controller, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { HostModelsError, HostModelsService } from './host-models.service';

/**
 * 모델이 보이는 모든 화면(Agent 다이얼로그 · 팀 슬롯 · 세션 설정 · 새 세션 · Runtime
 * Hosts)이 쓰는 하나의 읽기/갱신 경로. AuthGuard가 호스트 소유 계정의 접근을 확인한다.
 */
@Controller('api/agent-manager/hosts')
@UseGuards(AuthGuard)
export class HostModelsController {
  constructor(private readonly hostModels: HostModelsService) {}

  @Get(':managerAgentId/models')
  async get(@Param('managerAgentId') managerAgentId: string, @Res() res: Response) {
    try {
      return res.json(await this.hostModels.snapshot(managerAgentId));
    } catch (err) {
      return this.fail(res, err);
    }
  }

  /**
   * `{ force?: boolean }` — Refresh 버튼은 `force: true` 로 새 세션 선택지를 무조건 다시 묻는다. 화면의 자동
   * 갱신(본문 없음·false)은 오래됐거나 실행 파일이 바뀐 목록만 다시 묻는다.
   */
  @Post(':managerAgentId/models/refresh')
  async refresh(@Param('managerAgentId') managerAgentId: string, @Body() body: any, @Req() req: any, @Res() res: Response) {
    try {
      const issuedBy = `user:${req?.currentUser?.id ?? req?.user?.id ?? 'unknown'}`;
      return res.status(200).json(await this.hostModels.refresh(managerAgentId, issuedBy, { force: body?.force === true }));
    } catch (err) {
      return this.fail(res, err);
    }
  }

  private fail(res: Response, err: unknown) {
    if (err instanceof HostModelsError) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}
