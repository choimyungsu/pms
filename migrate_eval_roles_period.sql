-- =====================================================================
-- tb_eval_roles 기간(연도)별 분리 마이그레이션 (K-9)
--
--  * 여러 번 실행해도 안전(idempotent)합니다.
--    이미 컬럼/인덱스가 있으면 SKIP 메시지만 출력하고 넘어갑니다.
--  * MySQL Workbench / mysql CLI 에서 그대로 실행할 수 있습니다.
--    (저장 프로시저를 만들지 않으므로 DELIMITER 변경이 필요 없습니다.)
--
--  ※ 앱(app.js)이 부팅 시 utils/evalSchema.js 로 같은 작업을 자동 수행하므로
--     "Duplicate column name 'period_id' (1060)" 오류가 났다면
--     이미 적용된 상태입니다. 이 파일을 실행해 확인만 하면 됩니다.
--    또는: node utils/evalSchema.js
-- =====================================================================

SET @schema := DATABASE();

-- 1) period_id 컬럼 추가 -------------------------------------------------
SET @has_col := (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = 'tb_eval_roles' AND COLUMN_NAME = 'period_id'
);
SET @sql := IF(@has_col = 0,
    'ALTER TABLE `tb_eval_roles` ADD COLUMN `period_id` INT(11) NULL DEFAULT NULL COMMENT ''평가 기간 id (NULL=기간 미지정)''',
    'SELECT ''SKIP: tb_eval_roles.period_id 이미 존재'' AS info');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2) 기존 역할 → 최신(현재) 기간으로 백필 ---------------------------------
UPDATE `tb_eval_roles`
   SET `period_id` = (
       SELECT id FROM `tb_eval_periods` ORDER BY is_current DESC, year DESC LIMIT 1
   )
 WHERE `period_id` IS NULL
   AND EXISTS (SELECT 1 FROM `tb_eval_periods`);

-- 3) 유니크 키 변경: (user_id, eval_role) → (period_id, user_id, eval_role)
SET @idx_cols := (
    SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX)
      FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = 'tb_eval_roles' AND INDEX_NAME = 'uk_eval_role_user'
);
SET @sql := IF(@idx_cols IS NULL,
    'ALTER TABLE `tb_eval_roles` ADD UNIQUE INDEX `uk_eval_role_user` (`period_id`, `user_id`, `eval_role`)',
    IF(@idx_cols = 'period_id,user_id,eval_role',
        'SELECT ''SKIP: uk_eval_role_user 이미 기간 포함'' AS info',
        'ALTER TABLE `tb_eval_roles` DROP INDEX `uk_eval_role_user`, ADD UNIQUE INDEX `uk_eval_role_user` (`period_id`, `user_id`, `eval_role`)'));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4) period_id 인덱스 -----------------------------------------------------
SET @has_idx := (
    SELECT COUNT(*) FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = @schema AND TABLE_NAME = 'tb_eval_roles' AND INDEX_NAME = 'idx_eval_roles_period'
);
SET @sql := IF(@has_idx = 0,
    'ALTER TABLE `tb_eval_roles` ADD INDEX `idx_eval_roles_period` (`period_id`)',
    'SELECT ''SKIP: idx_eval_roles_period 이미 존재'' AS info');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5) 결과 확인 ------------------------------------------------------------
SHOW COLUMNS FROM `tb_eval_roles`;
SHOW INDEX FROM `tb_eval_roles`;
