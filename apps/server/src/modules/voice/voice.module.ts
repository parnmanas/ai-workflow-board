import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AdminGuard } from '../../common/guards/admin.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AgentSessionsModule } from '../agent-sessions/agent-sessions.module';
import { ContactsModule } from '../contacts/contacts.module';
import { VoiceController, VoiceEnginesController, VoiceLabController, VoiceOperatorsController, VoiceProposalsController } from './voice.controller';
import { VoiceAnnouncerService } from './voice-announcer.service';
import { OperatorHostCheckService } from './operator-host-check.service';
import { OperatorProjectCheckService } from './operator-project-check.service';
import { OperatorReportService } from './operator-report.service';
import { OperatorDecisionService } from './operator-decision.service';
import { OperatorProposalService } from './operator-proposal.service';
import { OperatorSessionContinuationService } from './operator-session-continuation.service';
import { InterruptedSessionsService } from './interrupted-sessions.service';
import { VoicePresenceService } from './voice-presence.service';
import { VoiceSupportService } from './voice-support.service';
import { VoiceService } from './voice.service';
import { VoiceLiveController } from './voice-live.controller';
import { VoicePhoneController, VoicePhoneResultController } from './voice-phone.controller';
import { VoicePhoneService } from './voice-phone.service';

/**
 * 음성 게이트웨이. 설정은 SystemSettings `voice.*`(voice-config.ts), 오디오는
 * 저장하지 않고 공급자와 화면 사이를 지나가기만 한다. 저장하는 것은 operator 의 작업 제안
 * (`AgentSessionPromptProposal` — 사용자 승인을 기다리므로 배포 재시작에도 남아야 한다)뿐이다. 음성 알림(VoiceAnnouncerService)·작업 보고 줄
 * (OperatorReportService)·화면 보기 상태(VoicePresenceService)도 메모리에만 두고, 소리는 요청될 때 한 번
 * 합성한다. docs/voice-operator.md 참조.
 */
@Module({
  // 작업 보고는 operator 세션에 서버가 대신 프롬프트를 보낸다(AgentSessionsService.promptOnBehalf).
  // 실시간 음성 비서는 연락처에서 사람을 찾는다(docs/contacts.md).
  imports: [AgentSessionsModule, ContactsModule],
  controllers: [VoiceController, VoiceLabController, VoiceEnginesController, VoiceOperatorsController, VoiceProposalsController, VoiceLiveController, VoicePhoneController, VoicePhoneResultController],
  providers: [OperatorSessionContinuationService, OperatorHostCheckService, OperatorProjectCheckService, VoiceService, VoiceAnnouncerService, OperatorReportService, OperatorDecisionService, OperatorProposalService, InterruptedSessionsService, VoicePresenceService, VoiceSupportService, VoicePhoneService, AuthGuard, AdminGuard, PermissionGuard],
  // OperatorDecisionService · OperatorProposalService — MCP 의 operator 도구(말로 받은 답 전하기 · 작업 제안)가 쓴다.
  exports: [OperatorSessionContinuationService, VoiceService, VoiceAnnouncerService, OperatorDecisionService, OperatorProposalService, InterruptedSessionsService, OperatorReportService, VoicePhoneService],
})
export class VoiceModule {}
