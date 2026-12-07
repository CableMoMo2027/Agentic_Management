import { describe, expect, it } from 'vitest';
import {
  HumanAiConsultationController,
  ProblemException,
  VirtualOfficeAuthority,
} from '../../apps/api/dist/index.js';

describe('P07-04 (AC-10 & SEC-11): On-demand Human-AI interaction, zero passive listening & barge-in', () => {
  it('enforces explicit invite, no passive listening, no agent duplication, no private leak, and separate project grant', async () => {
    const authority = new VirtualOfficeAuthority();
    authority.createOffice({
      officeId: 'office-ai-1',
      templateId: 'studio-open-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Host',
    });

    const controller = new HumanAiConsultationController(authority);
    try {
      // 1. AC-10 / SEC-11: Uninvited agent rejects utterance (zero passive listening)
      await expect(
        controller.sendUtterance({
          officeId: 'office-ai-1',
          zoneId: 'zone-ai-consult',
          agentId: 'agent-tl',
          speakerUserId: 'user-host',
          message: 'Are you passively listening?',
        }),
      ).rejects.toBeInstanceOf(ProblemException);

      // 2. Explicit text invite with visible badge & zero workspace access
      const session = controller.inviteAgent({
        officeId: 'office-ai-1',
        zoneId: 'zone-ai-consult',
        agentId: 'agent-tl',
        invitedByUserId: 'user-host',
        mode: 'text',
      });
      expect(session.visibleParticipantBadge).toContain('[AI · INVITED');
      expect(session.passiveListening).toBe(false);
      expect(session.grantsProjectTaskAccess).toBe(false);

      // 3. Cannot duplicate the same agent into another zone simultaneously
      expect(() =>
        controller.inviteAgent({
          officeId: 'office-ai-1',
          zoneId: 'zone-private-review',
          agentId: 'agent-tl',
          invitedByUserId: 'user-host',
          mode: 'text',
        }),
      ).toThrowError(ProblemException);

      // 4. Scoped utterance succeeds; attaching private engineering workspace leaks denied
      const reply = await controller.sendUtterance({
        officeId: 'office-ai-1',
        zoneId: 'zone-ai-consult',
        agentId: 'agent-tl',
        speakerUserId: 'user-host',
        message: 'Let us discuss API pagination design.',
      });
      expect(reply.replyText).toContain('Scoped office reply');

      await expect(
        controller.sendUtterance({
          officeId: 'office-ai-1',
          zoneId: 'zone-ai-consult',
          agentId: 'agent-tl',
          speakerUserId: 'user-host',
          message: 'Leak private repo',
          attachedPrivateWorkspaceId: 'ws-private-secret',
        }),
      ).rejects.toBeInstanceOf(ProblemException);

      // 5. SEC-11: Office invite does NOT grant project task execution without separate grant
      expect(() =>
        controller.assertSeparateProjectTaskGrant({
          sessionId: session.sessionId,
          projectTaskGrantId: null,
        }),
      ).toThrowError(ProblemException);

      expect(() =>
        controller.assertSeparateProjectTaskGrant({
          sessionId: session.sessionId,
          projectTaskGrantId: 'grant-proj-12345678',
        }),
      ).not.toThrow();

      // 6. Leave returns agent to assigned workspace and stops scoped interaction
      const closed = controller.revokeOrLeave(session.sessionId);
      expect(closed?.active).toBe(false);
      expect(closed?.returnedToWorkspace).toBe(true);

      await expect(
        controller.sendUtterance({
          officeId: 'office-ai-1',
          zoneId: 'zone-ai-consult',
          agentId: 'agent-tl',
          speakerUserId: 'user-host',
          message: 'After leave',
        }),
      ).rejects.toBeInstanceOf(ProblemException);
    } finally {
      controller.dispose();
    }
  });

  it('enforces speech consent, blocks external speech under localOnly, executes <150ms voice barge-in & revokes on member removal', async () => {
    const authority = new VirtualOfficeAuthority();
    authority.createOffice({
      officeId: 'office-ai-2',
      templateId: 'studio-open-v1',
      hostUserId: 'user-host',
      hostDisplayName: 'Host',
    });
    const inv = authority.createInvite({
      officeId: 'office-ai-2',
      actorUserId: 'user-host',
    });
    authority.redeemInvite({
      officeId: 'office-ai-2',
      inviteCode: inv.code,
      userId: 'user-alice',
      displayName: 'Alice',
    });

    const controller = new HumanAiConsultationController(authority);
    try {
      // Voice mode without explicit consent denied
      expect(() =>
        controller.inviteAgent({
          officeId: 'office-ai-2',
          zoneId: 'zone-ai-consult',
          agentId: 'agent-pm',
          invitedByUserId: 'user-alice',
          mode: 'voice',
          speechConsent: {
            consented: false,
            provider: 'local_stt_tts',
            localOnly: true,
          },
        }),
      ).toThrowError(ProblemException);

      // External speech provider forbidden under localOnly
      expect(() =>
        controller.inviteAgent({
          officeId: 'office-ai-2',
          zoneId: 'zone-ai-consult',
          agentId: 'agent-pm',
          invitedByUserId: 'user-alice',
          mode: 'voice',
          speechConsent: {
            consented: true,
            provider: 'authorized_external_speech',
            localOnly: true,
          },
        }),
      ).toThrowError(ProblemException);

      // Authorized local voice session
      const voiceSession = controller.inviteAgent({
        officeId: 'office-ai-2',
        zoneId: 'zone-ai-consult',
        agentId: 'agent-pm',
        invitedByUserId: 'user-alice',
        mode: 'voice',
        speechConsent: {
          consented: true,
          provider: 'local_stt_tts',
          localOnly: true,
        },
      });

      // AI Voice Barge-In (<150ms abort + audio track stop)
      const streamingPromise = controller.sendUtterance({
        officeId: 'office-ai-2',
        zoneId: 'zone-ai-consult',
        agentId: 'agent-pm',
        speakerUserId: 'user-alice',
        message: 'Explain the deployment steps',
        simulateStreamingMs: 2000,
      });

      // Wait one tick for stream to start, then trigger VAD speech_started barge-in
      await new Promise((r) => setTimeout(r, 15));
      const barge = controller.triggerVoiceBargeIn(voiceSession.sessionId);
      expect(barge.aborted).toBe(true);
      expect(barge.audioTrackStopped).toBe(true);
      expect(barge.abortLatencyMs).toBeLessThan(150);

      const streamRes = await streamingPromise;
      expect(streamRes.abortedByBargeIn).toBe(true);
      expect(streamRes.speechProviderUsed).toBe('local_stt_tts');

      // SEC-11: Revoking Alice immediately stops & revokes her AI consultation session
      authority.revokeMember('office-ai-2', 'user-host', 'user-alice');
      const afterRevoke = controller.getSession(voiceSession.sessionId);
      expect(afterRevoke?.active).toBe(false);
      expect(afterRevoke?.returnedToWorkspace).toBe(true);
    } finally {
      controller.dispose();
    }
  });
});
