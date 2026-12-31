import type {
  HarExporterFactory,
  HarExporterOptions
} from './HarExporterFactory.ts';
import type { HarExporter } from './HarExporter.ts';
import { DefaultHarExporter } from './DefaultHarExporter.ts';
import { Loader } from '../utils/Loader.ts';
import type { FileManager } from '../utils/FileManager.ts';
import type { Logger } from '../utils/Logger.ts';
import type {
  DefaultHarExporterOptions,
  Filter,
  Transformer
} from './DefaultHarExporterOptions.ts';
import { resolve } from 'node:path';

export class DefaultHarExporterFactory implements HarExporterFactory {
  constructor(
    private readonly fileManager: FileManager,
    private readonly logger: Logger
  ) {}

  public async create(options: HarExporterOptions): Promise<HarExporter> {
    const settings = await this.createSettings(options);
    const file = await this.fileManager.createTmpFile();

    return new DefaultHarExporter(this.logger, file, settings);
  }

  private async createSettings({
    filter,
    transform,
    rootDir,
    dedupe = false,
    redact = false,
    stable = false
  }: HarExporterOptions) {
    for (const [name, value] of Object.entries({ dedupe, redact, stable })) {
      if (typeof value !== 'boolean') {
        throw new TypeError(`The \`${name}\` option must be a boolean.`);
      }
    }

    const [preProcessor, postProcessor]: (Filter | Transformer | undefined)[] =
      await Promise.all(
        [filter, transform].map(path => this.loadCustomProcessor(path, rootDir))
      );

    return {
      dedupe,
      redact,
      stable,
      filter: preProcessor,
      transform: postProcessor,
      transformPath: transform
    } as DefaultHarExporterOptions;
  }

  private async loadCustomProcessor<T extends Filter | Transformer>(
    path: string | undefined,
    rootDir: string
  ): Promise<T | undefined> {
    let processor: T | undefined;

    if (path) {
      const absolutePath = resolve(rootDir, path);
      processor = await Loader.load(absolutePath);
    }

    return processor;
  }
}
