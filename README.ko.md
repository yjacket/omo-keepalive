# omo-keepalive

[English](README.md) | 한국어

goal이 도는 OMO 세션이 구독 사용량 한도에 닿으면 세션을 한도 대기(park) 상태로 멈춰 두었다가
리셋 시각에 이어서 돌리는 Senpi/OMO 확장이다.

## 설치

```sh
omo install git:github.com/yjacket/omo-keepalive
```

omo가 저장소를 `~/.omo/agent/git/github.com/yjacket/omo-keepalive`에 클론하고 `~/.omo/agent/settings.json`의 `packages`에 등록한다. 실행 중인 세션에서 `/reload`를 입력한다.

**업데이트:** `omo update --extensions`는 git으로 설치한 확장을 모두 갱신하고, `omo update --extension git:github.com/yjacket/omo-keepalive`는 이 확장만 갱신한다. 실행 중인 세션은 `/reload` 뒤나 새 세션에서 바뀐 내용을 쓴다.

예전 복사 스크립트로 설치했다면 `~/.omo/agent/extensions/omo-limitless/`를 지운다. 남겨 두면 패키지와 함께 로드된다.

예전 이름은 omo-limitless다. 처음 로드할 때 새 폴더가 없으면 `~/.omo/limitless`를 `~/.omo/keepalive`로 옮긴다.

## 동작

- keepalive가 켜져 있고 한도 대기 중이 아니면 상태 줄에 `🔄`가 뜬다. `/keepalive off`이면 사라진다.
- goal이 실행 중이고 5시간 창 사용률이 90%, 또는 7일 창이 95% 이상이면 다음 턴 경계에서 한도 대기에 들어간다. 오늘 리셋이면 상태 줄에 `⏸ 한도 대기 · HH:MM 재개`, 다른 날 리셋이면 `⏸ 한도 대기 · M/D HH:MM 재개`가 뜬다.
- 리셋까지 남은 시간이 레인의 `waitLimitMs` 이하면 세션 안에서 기다린다. 길면 park 기록을 남기고 종료한 뒤 리셋 때 다시 띄운다.
- 리셋 시각(+ `resumeGraceMs`)이 지나면 goal을 재개한다.
- 사용량 조회 전에 provider가 한도 오류를 돌려주면 그 자리에서 반응형 park를 한다. 오류에 리셋 시각이 없으면 상태 줄에 `⏸ 한도 대기 · 재개 시각 미정`이 뜨고, 30분 뒤 사용량을 확인한다. 한도가 풀렸거나 사용량을 읽을 수 없으면 park를 해제한다. 아직 한도를 넘었으면 일반 사용량 park로 바뀌어, 리셋 시각에 재개하거나 리셋 시각을 여전히 모르면 `pollMinIntervalMs`(최소 60초)마다 다시 확인한다. 확인이 실패하면 30분마다 다시 시도하고, 성공한 확인 없이 6시간이 지나면 park를 해제한다.
- 한 모델 계열에만 걸린 한도(`You've reached your Fable limit`, 또는 auth.json에서 실패한 모델에 걸린 아직 안 끝난 `modelBlocks`)는 park하지 않는다. 다른 모델은 쓸 수 있고 OMO fallback이 넘어간다. `All ... accounts ... are currently blocked`는 계정 자체에 아직 안 끝난 `blockedUntil`이 있을 때만 park한다.
- goal 자동 계속이 상한(연속 8번)에서 멈춰 OMO가 goal을 blocked로 바꿨고 마지막 턴이 한도 오류로 끝났으면, goal을 다시 active로 돌리고 사용자 메시지를 한 번 보내 쓸 수 있는 모델로 이어가게 한다. OMO는 fallback 시도 목록을 사용자 메시지에서만 비우고, 확장이 보낸 메시지로는 blocked goal을 풀지 않는다. 멈출 때마다 한 번이고, 성공한 턴 없이 3번 이어지면 그만두고 알린다. park 중이거나 goal이 아직 active면 보내지 않는다. OMO 5.1.70부터는 한도 대기가 상한에 세지지 않고 OMO가 스스로 다시 시도한다.
- keepalive가 다시 시작한 goal(리셋 때, 또는 위 메시지로)이 정책 거부(`Claude refused this request`, OpenAI의 `flagged for possible cybersecurity risk`)로 멈추면 OMO는 더 이어 가지 않고 goal은 사용자를 기다린다. keepalive는 상태 줄에 `⛔ 거부로 멈춤`을 띄우고, 멈춘 시각을 알림 위젯에 적고, 알림을 한 번 보낸다. 다시 보내거나 모델을 바꾸지 않는다. 재개는 omo-health가 맡는다. 직접 메시지를 입력하면 사라진다.
- keepalive가 goal을 멈춰 둔 동안에는 자동 실행(goal 이어가기, todo 알림, 알림 메시지, 다른 세션이 보낸 메시지)은 도구를 하나도 쓰지 않는다. 직접 입력한 메시지와 `/loop`나 훅이 대신 보낸 프롬프트는 서브에이전트 생성(`task`, `task_create`)을 뺀 도구를 그대로 쓴다. 파크가 시작될 때 이미 백그라운드에서 돌던 작업은 멈추지 않는다.

## 설정

`~/.omo/keepalive/config.json`. 없는 키는 기본값을 쓴다. 잘못된 값은 기본값으로 돌아가고, 세션 시작 때 잘못된 키를 적은 경고 알림이 한 번 뜬다(최대 3개, 나머지는 `외 N개`).
값은 `/keepalive set`으로 바꿀 수 있고, `enabled`를 제외한 파일 편집은 실행 중인 모든 세션에 반영된다.

| 키 | 기본값 | 설명 |
|---|---|---|
| `thresholds.fiveHour` | `90` | 5시간 창 사용률(%) 기준. 이 값 이상이면 park |
| `thresholds.sevenDay` | `95` | 7일 창 사용률(%) 기준. 이 값 이상이면 park |
| `waitLimitMs.anthropic-subscription` | `14400000` | 리셋까지 이 시간(ms) 이하면 세션 안에서 대기, 넘으면 종료 후 재실행 |
| `waitLimitMs.chatgpt-subscription` | `7200000` | 위와 같음 (ChatGPT 구독) |
| `enabled` | `true` | 전역 스위치 |
| `pollMinIntervalMs` | `60000` | 사용량 조회 최소 간격(ms) |
| `resumeGraceMs` | `60000` | 리셋 시각 뒤 재개 전 여유(ms) |

## 세션 대기 상태

`~/.omo/keepalive/park-state/<encodeURIComponent(sessionId)>.json`: 세션마다 내용이 달라질 때만 원자적으로 교체한다. `resetAt`은 Unix 밀리초(모르면 null), `allowBackground`는 한도 대기 중 여유가 있을 때만 참이다. 아래 health 기록과는 별개다.

분리 전 `warm.<provider>.on: false`는 계속 적용된다. 해당 구독(`anthropic-subscription` 또는 `chatgpt-subscription`)의 대기 파일에 `allowBackground: false`가 기록된다. 대기하지 않을 때의 keepwarm 설정이나 goal 재개에는 영향을 주지 않는다.

```json
{"v":1,"sessionId":"example","parked":false,"resetAt":null,"allowBackground":false}
```

## omo-health 연동

종료 후 재실행 경로는 `~/.omo-health/parks`에 park 기록을 쓴다. omo-health가 리셋
시각에 그 기록을 읽어 Orca 또는 herdr에서 세션을 다시 띄운다.

백그라운드 작업이 돌고 있는 동안에는 종료하지 않는다. 종료를 막는 것:

- 실행 중인 서브에이전트와 DAG 노드
- 백그라운드 eval 셀
- 백그라운드 셸 세션
- 모니터
- 대기 중인 ask-user 질문
- loop-guard 하드 정지
- 개수를 읽을 수 없는 그 밖의 소스

그 자리에서 기다리다가 모두 끝나고 세션이 끝남 알림을 처리한 뒤(다음 agent_settled)에만
종료한다. reload는 종료를 강제하지 않는다. reload 뒤에는 세션이 한 번 settle되고 짧은 유예가
지날 때까지 기다려, reload를 넘기고 살아남은 작업도 먼저 센다. 기다리는 동안(세션이 끝내 settle되지 않아도)은
일반 한도 대기 상태로 있다가 리셋 때 그 자리에서 재개한다.

터미널이 Orca나 herdr인데 최근에 살아 있는 omo-health 데몬이 없으면 종료하지 않는다.
Orca/herdr 재실행에는 park 재개를 지원하는 omo-health(`daemon.json`의 `park-resume`
capability)도 필요하다. 없으면 세션은 그 자리에서 기다린다.
세션은 그 자리에서 한도 대기로 남았다가 리셋 때 그대로 재개한다.

## self-launch 대체 경로

터미널이 Orca도 herdr도 아니면 `\omo-keepalive\` 아래에 한 번만 도는 예약 작업을 등록해
리셋 시각에 세션을 다시 띄운다. 등록에 실패하면 종료하지 않고 그 자리에서 기다린다.
작업은 스스로 지워지지 않는다. 다시 뜬 세션이 지운다. 세션이 끝내 돌아오지 않으면
작업이 남을 수 있으니 이렇게 지운다.

```powershell
Get-ScheduledTask -TaskPath \omo-keepalive\ | Unregister-ScheduledTask -Confirm:$false
```

## 세션별 스위치

`/keepalive off`, `/keepalive on`은 현재 세션만 끄고 켠다. 상태는
`~/.omo/keepalive/control/<sid>.json`에 저장된다.

```json
{"v":1,"mode":"off"}
```

`/keepalive`는 대기 상태, 사용률, 리셋 시각을 보여 준다.

## 명령

| 명령 | 하는 일 |
|---|---|
| `/keepalive` | 위의 화면 보기 (`/keepalive status`도 같다) |
| `/keepalive resume` | 한도 대기를 풀고 바로 재개. 여전히 임계치 위여도 재개 시점에 넘어 있던 창들이 리셋될 때까지 다시 대기하지 않는다(남은 사용량을 일부러 쓰는 것. 리셋 시각을 모르는 창은 보유하지 않는다). 그 밖의 창이 임계치를 넘거나, `/keepalive park`, `off` 뒤 `on`, 실제 한도 오류가 나면 다시 대기한다 |
| `/keepalive park` | 지금 세션 안에서 한도 대기. 현재 사용량이 이미 park 판정일 때만 동작하고, 아니면(사용량이 임계치 아래이거나 아직 판정이 없을 때) 대기를 걸지 않고 그 사실을 한 줄로 알린다 |
| `/keepalive off` / `on` | 이 세션에서 끄기 / 켜기 |
| `/keepalive set` | 설정 화면을 연다. 터미널 UI 밖에서는 설정 목록을 출력한다 |
| `/keepalive set <item> <value>` | 설정 하나를 바꾼다. item은 목록의 왼쪽 열이다. 예: `set threshold 5h 95`, `set wait claude 3h` |

## 설정 화면

5시간·7일 한도 임계치와 구독별 리셋 대기 시간을 바꿀 수 있다.

키: `↑↓` 이동, `←→` 변경, `Enter`/`Space` 다음 값, `r` 기본값, `s` 저장, `q`/`Esc` 닫기 (저장하지 않은 변경이 있으면 두 번 누른다).


## 하지 않는 일

- 토큰을 갱신하지 않는다.
- 다른 provider로 넘기지 않는다.
- 유료 초과 사용으로 넘기지 않는다.
- 도구를 등록하지 않는다.

## 개발

- 브랜치를 딴 git worktree에서 작업하고 `master`로 PR을 연다. `master`에 직접 push할 수 없고, PR은 `test` 체크가 통과해야 머지된다.
- 로컬 테스트는 `npm test`(`node --test`)로 돌린다. 엔진 테스트(`test/notice-request.test.mjs`, `test/senpi-store.test.mjs`)는 설치된 omo-ai(`bun add -g omo-ai`)가 필요하고, CI도 설치해서 돌린다.
- 작업 사본을 omo에서 잠깐 확인할 때만 `omo install C:/dev/omo/omo-keepalive`를 쓰고, 끝나면 git 설치로 되돌린다.
- 실제 테스트는 진짜 `~/.omo`, 돌고 있는 omo-health 데몬, 예약 작업을 건드리면 안 된다. `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `PI_CODING_AGENT_DIR`를 임시 폴더로 돌린다.
