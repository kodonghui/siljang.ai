# 날짜별 제작 목록 — TASK-132 · API-051

바탕: PR #400의 `26b65b4c6120a82348228e470f12b092a04531f8`. 누락 제작·권한·되돌리기 경계에 대한 실장님 확인: Orca `msg_7ea9670e9851`.

## 응답 필드와 원천

| 응답 필드 | 원천과 계산 |
| --- | --- |
| `day` | 달력 입력 검사기를 통과한 경로 날짜. 픽업 일시를 `shops.time_zone`으로 바꾼 날짜로 고름 |
| `order.orderId`, `order.orderNo`, `status`, `pickupAt` | `orders.id`, `order_no`, `status`, `pickup_at`. 시각은 가게 시간대 오프셋을 붙임. 픽업 일시, 주문번호 순 |
| `courierPickup`, `isRemake` | `order_details.courier_pickup`, `orders.remake_of_order_id IS NOT NULL` |
| `summary.size`, `flavor`, `designOption`, `design` | `orders.version`과 같은 `order_details`의 네 식별자로 해당 가게·가격표의 `price_options.name`(크기·맛·디자인 옵션), `designs.name`(도안)을 읽음 |
| `summary.lettering`, `colors`, `designNotes`, `extras` | 현재 내용의 `lettering`, `colors`, `design_notes`, 같은 내용의 `order_detail_extras`가 참조하는 `price_options.name`(순번, ID 순) |
| `summary.allergyAnswer`, `allergyConsent`, `excludedIngredients` | 현재 내용의 `allergy_answer`, `allergy_consent`, `excluded_ingredients`. 거부면 답은 null, 제외 재료는 동의와 무관(빈 값은 null) |
| `summary.referencePhotoCount` | 주문의 `draft_id`에 붙은 현재 `reference_photos` 수. 지운 사진 제외, API-045와 같은 10장 한도, 초안 없는 재제작은 0 |
| `production.productionId`, `needsCustomMaterial`, `customMaterialOrderedAt`, `productionStartedAt`, `completedAt`, `changedAfterStart` | `productions.id`, `needs_custom_material`, `custom_material_ordered_at`, `production_started_at`, `completed_at`, `changed_after_start` |
| `production.handedOverAt`, `handoverKind`, `noPickupAt`, `discardedAt` | `productions.handed_over_at`, `handover_kind`, `no_pickup_at`, `discarded_at` |
| `production.completionPhotos` | `completion_photos.storage_key`로 15분 서명 주소만 만들고, 그 사진의 `photo_consents.consented`·`withdrawn_at`으로 동의 상태를 표시. 위치, ID 순 |
| `production.undoableUntil`, `revision` | 아래 기한 표와 `productions.xmin::text`. API-045와 공통 |

### 보이는 주문

| 상태 | 목록에 보임 |
| --- | --- |
| 결제 전: `requested`, `awaiting_payment`, `payment_overdue` | 아니요 |
| 확정: `confirmed`(재제작 포함) | 예 |
| 받음: `received`; 미수령: `no_pickup` | 예 |
| 취소: `cancelled`; 거절: `rejected` | 아니요 |
| 변경 요청 협의: `change_requests.requested`; 차액 결제 중: `change_requests.awaiting_difference` | 주문이 확정돼 있으면 예. 아직 반영되지 않은 문구·일시가 아니라 `orders.version`과 그 픽업 일시를 읽음 |

API-045와 같이 개인정보가 지워졌거나 종료 후 30일이 지난 주문을 제외합니다. 가게 범위를 우회하는 쿼리 매개변수는 쓰지 않습니다. 계약 한도 100건까지 나누지 않고, 한도 밖 자료는 일부만 200으로 내보내지 않습니다.

### 표시의 되돌리기 기한

| 확정 상태와 현재 표시 | `undoableUntil` |
| --- | --- |
| 재료 주문·제작 시작·완성 표시가 모두 없거나 기한이 지남 | null |
| 되돌릴 수 있는 표시 1개 | 그 표시 시각 + 5분 |
| 되돌릴 수 있는 표시 여럿 | 각 표시 시각 + 5분 중 가장 늦은 값 |
| 가장 늦은 기한에 정확히 닿음 | null. 기존 API-045의 표시 규칙은 `>`이고 `production_undos` 저장 제약은 `<=` |
| 주문이 확정 상태가 아님 | null |

되돌려 비워진 표시는 계산하지 않습니다. 제작 행을 쓰면 `revision`이 바뀝니다. 주문 상태와 버전, 사진의 동의만 바뀌면 제작 행의 `xmin`은 그대로일 수 있습니다. TASK-133의 명령은 `revision`과 별개로 잠금 안에서 주문 상태를 다시 확인해야 합니다.

## 수락 기준과 시험 근거

| 조건 | 자동 시험 |
| --- | --- |
| SPEC-050 #1 | 확정 2건과 결제 전 1건에서 확정 2건만. 받음·미수령 포함, 취소·거절·기한 지남 제외, 타 가게 격리, 픽업 일시·주문번호 순 |
| SPEC-050 #2 | 해당 주문의 땅콩 제외, 알레르기 답, 초 추가, 디자인과 현재 주문 내용. 지운 참고 사진 제외 및 API-045와 같은 수 |
| SPEC-050 #3 | 거부 주문은 `declined`와 답 null, 제외 재료 유지. 주문이 지워졌거나 종료 후 30일이 지났다면 조회 제외 |
| API-051 200 | 최대 100건 및 빈 목록을 OpenAPI `ProductionDay` 스키마로 검사. 가게 시간대 자정 앞뒤 1분, 변경 협의·차액 결제 중 현재 버전, 서명 주소·동의, 되돌리기 경계 |
| API-051 401·404·422 | 실제 서버 세션으로 쿠키 없음·가게 불일치, 미등록, 틀린 날짜 형식·존재하지 않는 날짜를 OpenAPI `Problem`으로 검사 |
| API-051 default | 제작 행 누락·접속기록 쓰기 실패·100건 초과는 500. 누락은 운영 로그에 고정 코드 `production_missing`과 주문 ID만, 응답에 값 없음 |
| 스냅샷·권한 | 1건/30건 및 완성 사진 0장/3장에서 트랜잭션 제어문을 제외한 서버 질의 목록이 같음(세션·가게 조회 3, 목록 SELECT 1, 접속기록 INSERT 1). SELECT 뒤 다른 연결에서 제작 행을 고쳐도 그 응답은 조회 당시 값. 실제 제한 역할에 기존 열 권한만 적용 |

시험: `app/server/test/production-day.test.ts`, `owner-orders.test.ts`, `cross-shop.test.ts`. 개인정보 접속기록은 읽기 트랜잭션에 대상 ID만 남기고, 운영 로그·접속기록에 알레르기·제외 재료·문구를 남기지 않습니다. 손님 이름·전화번호·계좌·참고 사진 주소를 응답에 넣지 않습니다. 새 이행과 공개 역할 권한은 없습니다.

## 확인 범위와 후속 작업

- 0071·0072는 입금 확인 시 제작을 함께 넣고, 0075는 입금 확인 취소 시 제작을 지웁니다. 차액 반영은 기존 제작 표시를 사용합니다. 현재 맞춤 재료 필요 여부를 정하는 작성 경로가 없어 스키마 기본값은 false이고, 조회는 저장된 값만 사용합니다.
- 제약이 확정 주문의 제작 행 존재까지 보장하지 않으므로 누락을 값을 꾸미거나 조용히 생략하지 않습니다. TASK-142의 확정된 재제작 주문과 제작 행은 같은 트랜잭션에 만들어야 합니다.
- 0078·0079 취소 경로의 새 업무 알림과 별도로, SPEC-050의 독립 `order_cancelled` 사장님 알림이 생성되는 경로는 확인하지 못했습니다. 이 작업에서 알림 생성·발신을 추가하지 않았습니다.
- 새 화면, 실제 계정·카카오 발신·결제·송금·장부 전송·스테이징·배포·병합은 범위 밖입니다.
