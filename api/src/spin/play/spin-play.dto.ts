import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/** Trimmed; line breaks, tabs and other control characters become one space. "" = not given. */
const Clean = (): PropertyDecorator =>
  Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    // eslint-disable-next-line no-control-regex
    return value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim() || undefined;
  });

export class SpinMobileDto {
  @IsString() @MaxLength(20)
  mobile!: string;
}

export class SpinVerifyOtpDto extends SpinMobileDto {
  /** From the send-OTP answer. */
  @IsString() @Matches(/^[A-Za-z0-9]{10,40}$/, { message: 'otpRef is not valid' })
  otpRef!: string;

  @IsString() @Matches(/^\d{4,8}$/, { message: 'Enter the OTP you received' })
  otp!: string;
}

/** `termsHash` of the terms the outlet ticked. May be left out once the entry has accepted the current ones. */
const TermsHash = (): PropertyDecorator => (target, name) => {
  IsOptional()(target, name);
  Matches(/^[0-9a-f]{64}$/, { message: 'termsHash is not valid' })(target, name);
};

export class SpinRequestDto {
  /** A new random key per spin, repeated when the same spin is retried. crypto.randomUUID() fits. */
  @IsString() @Matches(/^[A-Za-z0-9_-]{16,64}$/, { message: 'requestKey must be 16 to 64 letters, digits, hyphens or underscores' })
  requestKey!: string;

  @TermsHash()
  termsHash?: string;
}

export class SpinGiftDto {
  @IsString() @MaxLength(40)
  prizeId!: string;
}

/** Multipart form, so every value is text. The file field is `panPhoto`. */
export class SpinClaimDto {
  /** `claim.version` from the entry's state. */
  @IsString() @Matches(/^\d{1,9}$/, { message: 'version is not valid' })
  version!: string;

  @Clean() @IsString({ message: 'Enter the name' }) @MaxLength(120)
  name!: string;

  @Clean() @IsString({ message: 'Enter the address' }) @MaxLength(500)
  address!: string;

  @Clean() @IsOptional() @IsString() @MaxLength(100)
  city?: string;

  @Clean() @IsOptional() @IsString() @MaxLength(100)
  state?: string;

  @Clean() @IsOptional() @IsString() @Matches(/^[1-9]\d{5}$/, { message: 'The PIN code must have 6 digits' })
  pincode?: string;

  @Clean()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.replace(/\s/g, '').toUpperCase() : value))
  @IsOptional() @IsString() @Matches(/^[A-Z]{5}[0-9]{4}[A-Z]$/, { message: 'The PAN number must look like ABCDE1234F' })
  panNumber?: string;

  @TermsHash()
  termsHash?: string;
}
