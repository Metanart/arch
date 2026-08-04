import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  UpdateDateColumn
} from 'typeorm'

import { BaseEntity } from '@/Shared/entities'
import { SourceEntity } from '@/Sources/entities'

@Entity({ name: 'models' })
@Index(['archivePath'])
export class ModelEntity extends BaseEntity {
  @Column({ type: 'varchar' })
  name!: string

  @Column({ type: 'varchar', unique: true })
  modelDirPath!: string

  @Column({ type: 'varchar' })
  archivePath!: string

  @Column({ type: 'varchar', nullable: true })
  sourceId!: string | null

  @ManyToOne(() => SourceEntity, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'sourceId' })
  source!: SourceEntity | null

  @Column({ type: 'int', default: 0 })
  stlCount!: number

  @Column({ type: 'int', default: 0 })
  imageCount!: number

  @CreateDateColumn({ type: 'datetime', default: () => 'CURRENT_TIMESTAMP' })
  createdAt!: Date

  @UpdateDateColumn({
    type: 'datetime',
    default: () => 'CURRENT_TIMESTAMP',
    onUpdate: 'CURRENT_TIMESTAMP'
  })
  updatedAt!: Date
}
