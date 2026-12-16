-- ============================================================
-- 인사평가 모듈 신규 테이블
--  - 기존 테이블(tb_user, tb_dept 등)은 전혀 변경하지 않습니다.
--  - 평가 역할(팀장/본부장/대표)은 tb_eval_roles 로 별도 관리하여
--    기존 tb_user.role(admin/user) 로직에 영향을 주지 않습니다.
-- ============================================================

-- 1) 평가 기간 (연도별)
CREATE TABLE IF NOT EXISTS `tb_eval_periods` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `year` INT(11) NOT NULL,
    `title` VARCHAR(200) NOT NULL DEFAULT '' COLLATE 'utf8mb4_general_ci',
    `status` VARCHAR(20) NOT NULL DEFAULT 'open' COLLATE 'utf8mb4_general_ci', -- open | closed
    `self_due` DATE NULL DEFAULT NULL,
    `leader_due` DATE NULL DEFAULT NULL,
    `division_due` DATE NULL DEFAULT NULL,
    `ceo_due` DATE NULL DEFAULT NULL,
    `is_current` TINYINT(1) NOT NULL DEFAULT 0,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    `updated_at` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    UNIQUE INDEX `uk_eval_period_year` (`year`) USING BTREE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 2) 평가 항목 (정량 / 정성, textarea)
CREATE TABLE IF NOT EXISTS `tb_eval_items` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `period_id` INT(11) NOT NULL,
    `name` VARCHAR(300) NOT NULL COLLATE 'utf8mb4_general_ci',
    `item_type` VARCHAR(20) NOT NULL DEFAULT 'qual' COLLATE 'utf8mb4_general_ci', -- quant(정량) | qual(정성)
    `input_type` VARCHAR(20) NOT NULL DEFAULT 'textarea' COLLATE 'utf8mb4_general_ci',
    `guide` TEXT NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `placeholder` TEXT NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `max_score` DECIMAL(6,2) NOT NULL DEFAULT 100.00,
    `weight` DECIMAL(6,2) NOT NULL DEFAULT 1.00,
    `is_required` TINYINT(1) NOT NULL DEFAULT 1,
    `sort_order` INT(11) NOT NULL DEFAULT 0,
    `is_active` TINYINT(1) NOT NULL DEFAULT 1,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    `updated_at` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    INDEX `idx_eval_items_period` (`period_id`) USING BTREE,
    INDEX `idx_eval_items_sort` (`sort_order`) USING BTREE,
    CONSTRAINT `fk_eval_items_period`
        FOREIGN KEY (`period_id`) REFERENCES `tb_eval_periods` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 3) 평가 역할 (팀장 / 본부장 / 대표이사) - 권한 관리 (평가 기간(연도)별 분리)
CREATE TABLE IF NOT EXISTS `tb_eval_roles` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `period_id` INT(11) NULL DEFAULT NULL COMMENT '평가 기간 id (NULL=기간 미지정)',
    `user_id` INT(11) NOT NULL,
    `eval_role` VARCHAR(20) NOT NULL COLLATE 'utf8mb4_general_ci', -- team_leader | division_head | ceo
    `department_id` INT(11) NULL DEFAULT NULL,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    UNIQUE INDEX `uk_eval_role_user` (`period_id`, `user_id`, `eval_role`) USING BTREE,
    INDEX `idx_eval_roles_dept` (`department_id`) USING BTREE,
    INDEX `idx_eval_roles_period` (`period_id`) USING BTREE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 3-1) 기존 DB 적용분 (수동 DDL) — 멱등 스크립트 사용 권장: mysql -u <user> -p <db> < migrate_eval_roles_period.sql
-- ALTER TABLE `tb_eval_roles` ADD COLUMN `period_id` INT(11) NULL DEFAULT NULL COMMENT '평가 기간 id (NULL=기간 미지정)';
-- UPDATE `tb_eval_roles` SET period_id = (SELECT id FROM tb_eval_periods ORDER BY is_current DESC, year DESC LIMIT 1) WHERE period_id IS NULL;
-- ALTER TABLE `tb_eval_roles` DROP INDEX `uk_eval_role_user`;
-- ALTER TABLE `tb_eval_roles` ADD UNIQUE INDEX `uk_eval_role_user` (`period_id`, `user_id`, `eval_role`);
-- ALTER TABLE `tb_eval_roles` ADD INDEX `idx_eval_roles_period` (`period_id`);

-- 4) 평가서 (기간 + 대상자)
CREATE TABLE IF NOT EXISTS `tb_eval_sheets` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `period_id` INT(11) NOT NULL,
    `evaluatee_id` INT(11) NOT NULL,
    `department_id` INT(11) NULL DEFAULT NULL,
    `eval_level` TINYINT(1) NOT NULL DEFAULT 1,           -- 1:팀원 2:팀장 3:본부장
    `evaluatee_name` VARCHAR(255) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `dept_name` VARCHAR(255) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `leader_id` INT(11) NULL DEFAULT NULL,
    `division_id` INT(11) NULL DEFAULT NULL,
    `ceo_id` INT(11) NULL DEFAULT NULL,
    `stages` VARCHAR(120) NOT NULL DEFAULT 'self' COLLATE 'utf8mb4_general_ci', -- 적용 단계 체인
    `submitted_stages` VARCHAR(120) NOT NULL DEFAULT '' COLLATE 'utf8mb4_general_ci',
    `current_stage` VARCHAR(20) NOT NULL DEFAULT 'self' COLLATE 'utf8mb4_general_ci',
    `status` VARCHAR(20) NOT NULL DEFAULT 'in_progress' COLLATE 'utf8mb4_general_ci', -- in_progress | finalized
    `self_total` DECIMAL(6,2) NULL DEFAULT NULL,
    `leader_total` DECIMAL(6,2) NULL DEFAULT NULL,
    `division_total` DECIMAL(6,2) NULL DEFAULT NULL,
    `ceo_total` DECIMAL(6,2) NULL DEFAULT NULL,
    `final_total` DECIMAL(6,2) NULL DEFAULT NULL,
    `final_grade` VARCHAR(20) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `grade_override` VARCHAR(20) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `self_submitted_at` DATETIME NULL DEFAULT NULL,
    `leader_submitted_at` DATETIME NULL DEFAULT NULL,
    `division_submitted_at` DATETIME NULL DEFAULT NULL,
    `ceo_submitted_at` DATETIME NULL DEFAULT NULL,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    `updated_at` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    UNIQUE INDEX `uk_eval_sheet` (`period_id`, `evaluatee_id`) USING BTREE,
    INDEX `idx_eval_sheets_leader` (`leader_id`) USING BTREE,
    INDEX `idx_eval_sheets_division` (`division_id`) USING BTREE,
    INDEX `idx_eval_sheets_ceo` (`ceo_id`) USING BTREE,
    INDEX `idx_eval_sheets_status` (`status`) USING BTREE,
    CONSTRAINT `fk_eval_sheets_period`
        FOREIGN KEY (`period_id`) REFERENCES `tb_eval_periods` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 5) 평가서 항목별 응답 (단계별)
CREATE TABLE IF NOT EXISTS `tb_eval_answers` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `sheet_id` INT(11) NOT NULL,
    `item_id` INT(11) NOT NULL,
    `stage` VARCHAR(20) NOT NULL COLLATE 'utf8mb4_general_ci', -- self | leader | division | ceo
    `content` LONGTEXT NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `score` DECIMAL(6,2) NULL DEFAULT NULL,
    `comment` TEXT NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `updated_at` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    UNIQUE INDEX `uk_eval_answer` (`sheet_id`, `item_id`, `stage`) USING BTREE,
    CONSTRAINT `fk_eval_answers_sheet`
        FOREIGN KEY (`sheet_id`) REFERENCES `tb_eval_sheets` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 6) 등급 기준
CREATE TABLE IF NOT EXISTS `tb_eval_grades` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `period_id` INT(11) NULL DEFAULT NULL,
    `code` VARCHAR(20) NOT NULL COLLATE 'utf8mb4_general_ci',
    `name` VARCHAR(50) NOT NULL COLLATE 'utf8mb4_general_ci',
    `min_score` DECIMAL(6,2) NOT NULL DEFAULT 0.00,
    `max_score` DECIMAL(6,2) NOT NULL DEFAULT 100.00,
    `sort_order` INT(11) NOT NULL DEFAULT 0,
    `color` VARCHAR(20) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    PRIMARY KEY (`id`) USING BTREE,
    INDEX `idx_eval_grades_period` (`period_id`) USING BTREE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 7) 평가 항목 유형 (기술부서 / 사업부서 / 임원용 등)
CREATE TABLE IF NOT EXISTS `tb_eval_item_groups` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `period_id` INT(11) NOT NULL,
    `name` VARCHAR(100) NOT NULL COLLATE 'utf8mb4_general_ci',
    `description` VARCHAR(255) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `sort_order` INT(11) NOT NULL DEFAULT 0,
    `is_default` TINYINT(1) NOT NULL DEFAULT 0,
    `is_active` TINYINT(1) NOT NULL DEFAULT 1,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    `updated_at` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    UNIQUE INDEX `uk_eval_item_group` (`period_id`, `name`) USING BTREE,
    CONSTRAINT `fk_eval_item_groups_period`
        FOREIGN KEY (`period_id`) REFERENCES `tb_eval_periods` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 8) 소속(부서) / 직책(평가 레벨) → 항목 유형 매핑
--    map_type: 'department' | 'level' | 'user', target_id: 부서id / eval_level / user_id
CREATE TABLE IF NOT EXISTS `tb_eval_group_maps` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `period_id` INT(11) NOT NULL,
    `map_type` VARCHAR(20) NOT NULL COLLATE 'utf8mb4_general_ci',
    `target_id` INT(11) NOT NULL,
    `group_id` INT(11) NOT NULL,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    UNIQUE INDEX `uk_eval_group_map` (`period_id`, `map_type`, `target_id`) USING BTREE,
    INDEX `idx_eval_group_maps_group` (`group_id`) USING BTREE,
    CONSTRAINT `fk_eval_group_maps_period`
        FOREIGN KEY (`period_id`) REFERENCES `tb_eval_periods` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT `fk_eval_group_maps_group`
        FOREIGN KEY (`group_id`) REFERENCES `tb_eval_item_groups` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE
) COLLATE='utf8mb4_general_ci' ENGINE=InnoDB;

-- 9) 평가 항목 → 유형 연결 컬럼 (NULL = 공통 항목: 모든 대상자에게 적용)
--    ※ 이미 컬럼이 있으면 아래 ALTER 는 오류가 나므로 무시하고 넘어가도 됩니다.
ALTER TABLE `tb_eval_items`
    ADD COLUMN `group_id` INT(11) NULL DEFAULT NULL COMMENT '평가 항목 유형 id (NULL=공통)';
ALTER TABLE `tb_eval_items`
    ADD INDEX `idx_eval_items_group` (`group_id`);
