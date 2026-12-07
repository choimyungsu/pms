-- ============================================================
-- 기능설명 (Feature Description) 모듈 신규 테이블
-- ============================================================
-- 배경
--   "기능설명" 메뉴를 신규로 만들고, 지식관리처럼 좌측에 트리(분류) 관리,
--   우측에 자료 목록을 두는 구조.
--   HTML 첨부파일을 업로드하면 그 HTML 을 그대로 보관하고,
--   - 바로 보기(샌드박스 미리보기)
--   - 소스 수정(에디터)
--   가 가능하도록 한다.
--
-- 기존 테이블(tb_knowledge*, tb_user 등)은 전혀 건드리지 않는다.
-- 신규 테이블 2개만 추가하므로 기존 화면/소스에 영향이 없다.
--
-- 실행
--   mysql -h <host> -u <user> -p <database> < create_feature_tables.sql
-- ============================================================

-- 1) 분류 트리 (지식관리의 tb_knowledge_categories 와 동일한 self-reference 구조)
CREATE TABLE IF NOT EXISTS `tb_feature_categories` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(255) NOT NULL COLLATE 'utf8mb4_general_ci',
    `parent_id` INT(11) NULL DEFAULT NULL,
    `sort_order` INT(11) NOT NULL DEFAULT 0,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    `updated_at` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    INDEX `idx_feature_cat_parent` (`parent_id`) USING BTREE,
    INDEX `idx_feature_cat_sort` (`sort_order`) USING BTREE,
    CONSTRAINT `fk_feature_categories_parent`
        FOREIGN KEY (`parent_id`) REFERENCES `tb_feature_categories` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE
)
COLLATE='utf8mb4_general_ci'
ENGINE=InnoDB
AUTO_INCREMENT=1
;

-- 2) 기능설명 문서
--    html_content : 업로드한 HTML 원본(수정 대상) — LONGTEXT
--    description  : 목록에 보여줄 요약
--    source_filename : 업로드 당시 원본 파일명
--    is_active    : 목록 노출 여부 (삭제 대신 보관 가능)
CREATE TABLE IF NOT EXISTS `tb_feature_docs` (
    `id` INT(11) NOT NULL AUTO_INCREMENT,
    `category_id` INT(11) NOT NULL,
    `title` VARCHAR(255) NOT NULL COLLATE 'utf8mb4_general_ci',
    `description` TEXT NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `html_content` LONGTEXT NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `source_filename` VARCHAR(255) NULL DEFAULT NULL COLLATE 'utf8mb4_general_ci',
    `source_size` INT(11) NOT NULL DEFAULT 0,
    `is_active` TINYINT(1) NOT NULL DEFAULT 1,
    `creator_id` INT(11) NULL DEFAULT NULL,
    `created_at` TIMESTAMP NULL DEFAULT current_timestamp(),
    `updated_at` TIMESTAMP NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
    PRIMARY KEY (`id`) USING BTREE,
    INDEX `idx_feature_docs_category` (`category_id`) USING BTREE,
    INDEX `idx_feature_docs_creator` (`creator_id`) USING BTREE,
    INDEX `idx_feature_docs_active` (`is_active`) USING BTREE,
    CONSTRAINT `fk_feature_docs_category`
        FOREIGN KEY (`category_id`) REFERENCES `tb_feature_categories` (`id`)
        ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT `fk_feature_docs_creator`
        FOREIGN KEY (`creator_id`) REFERENCES `tb_user` (`id`)
        ON UPDATE CASCADE ON DELETE SET NULL
)
COLLATE='utf8mb4_general_ci'
ENGINE=InnoDB
AUTO_INCREMENT=1
;
